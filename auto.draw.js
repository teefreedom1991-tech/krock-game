const DB_BASE = 'https://' + 'krock-game-default-rtdb' + '.firebaseio.com';
const DATA_URL = `${DB_BASE}/game36_data.json`;
const MODE_URL = `${DB_BASE}/g36_mode.json`;
const PAYOUT_RATE = 30;

async function runAutoDraw() {
  // คำนวณเวลาเกาหลีใต้ (KST / GMT+9)
  const nowUtc = new Date();
  const kstTime = new Date(nowUtc.getTime() + 9 * 60 * 60 * 1000);
  const yyyy = kstTime.getUTCFullYear();
  const mm = String(kstTime.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(kstTime.getUTCDate()).padStart(2, '0');
  const todayKey = `${yyyy}-${mm}-${dd}`;
  const drawTime = `${dd}/${mm} 18:00:00`;
  // 1. ดึงข้อมูลล่าสุดจาก Firebase
  const res = await fetch(DATA_URL);
  const state = await res.json();
  if (!state) {
    console.log('ไม่พบข้อมูลใน game36_data.json');
    return;
  }

  // ป้องกันการออกรางวัลซ้ำในวันเดียวกัน
  if (state.lastAutoDrawDate === todayKey) {
    console.log(`วันที่ ${todayKey} ออกรางวัลไปแล้ว ข้ามการทำงาน`);
    return;
  }

  // เช็กโหมดออกรางวัลล่าสุด (ทั้งใน state และ g36_mode.json)
  let currentMode = state.game36Mode || 'random';
  try {
    const modeRes = await fetch(MODE_URL);
    const modeData = await modeRes.json();
    if (modeData !== null && modeData !== undefined) {
      currentMode = modeData;
    }
  } catch (e) {}

  const currentRound = Number(state.round || 1);
  if (!Array.isArray(state.slips)) state.slips = [];
  if (!Array.isArray(state.drawHistory)) state.drawHistory = [];
  if (!state.users) state.users = {};
  if (typeof state.houseProfit !== 'number') state.houseProfit = 0;

  // 2. รวมยอดเดิมพันทั้งหมดในรอบนี้ และยอดแทงแยกตามตัวสัตว์ (1-36)
  let totalPool = 0;
  const itemTotals = {};
  for (let i = 1; i <= 36; i++) itemTotals[i] = 0;

  state.slips.forEach((slip) => {
    if (slip.round <= currentRound && slip.status === 'pending' && Array.isArray(slip.items)) {
      slip.items.forEach((it) => {
        totalPool += Number(it.amount || 0);
        if (itemTotals[it.itemId] !== undefined) {
          itemTotals[it.itemId] += Number(it.amount || 0);
        }
      });
    }
  });

  // 3. คำนวณเพดานยอดจ่ายสูงสุดและระบบ Auto-Shield 50% (สูตรเดิม 100%)
  let maxAllowedPayout = totalPool;
  const allowLossRound = Math.random() < 0.50;

  if (allowLossRound && state.houseProfit > 0) {
    const maxLossByPercent = totalPool * 0.50;
    const actualAllowedLoss = Math.min(maxLossByPercent, state.houseProfit);
    maxAllowedPayout = totalPool + actualAllowedLoss;
  }

  let winningSafeIds = [];
  let allSafeIds = [];

  for (let i = 1; i <= 36; i++) {
    const potentialPayout = itemTotals[i] * PAYOUT_RATE;
    if (potentialPayout <= maxAllowedPayout) {
      allSafeIds.push(i);
      if (itemTotals[i] > 0) {
        winningSafeIds.push(i);
      }
    }
  }

  let candidateIds = winningSafeIds.length > 0 ? winningSafeIds : allSafeIds;

  if (currentMode === 'random') {
    const currentBank = Number(state.houseProfit || 0);
    const maxLossShield = currentBank > 0 ? (currentBank * 0.5) : (totalPool * 0.5);
    const safeRandomPool = [];

    for (let i = 1; i <= 36; i++) {
      const netLossIfWin = (itemTotals[i] * PAYOUT_RATE) - totalPool;
      if (netLossIfWin <= maxLossShield) {
        safeRandomPool.push(i);
      }
    }

    if (safeRandomPool.length > 0) {
      candidateIds = safeRandomPool;
    } else {
      candidateIds = winningSafeIds.length > 0 ? winningSafeIds : allSafeIds;
    }
  }

  if (typeof currentMode === 'number' && currentMode >= 1 && currentMode <= 36) {
    candidateIds = [currentMode];
  }

  // กรณีพิเศษ: หากแทงหนักจนเกินเพดานทุกตัว ให้เลือกตัวที่จ่ายน้อยที่สุด
  if (candidateIds.length === 0) {
    let minPayout = Infinity;
    for (let i = 1; i <= 36; i++) {
      const p = itemTotals[i] * PAYOUT_RATE;
      if (p < minPayout) {
        minPayout = p;
        candidateIds = [i];
      } else if (p === minPayout) {
        candidateIds.push(i);
      }
    }
  }

  // 4. สุ่มออกรางวัลจากกลุ่มที่คัดเลือกไว้
  const winId = candidateIds[Math.floor(Math.random() * candidateIds.length)];

  // 5. ตรวจโพยและจ่ายเงินรางวัลเข้ากระเป๋าผู้เล่น
  let roundTotalPayout = 0;
  for (const slip of state.slips) {
    if (slip.round === currentRound && slip.status === 'pending') {
      slip.winItemId = winId;
      let winPayout = 0;
      if (Array.isArray(slip.items)) {
        slip.items.forEach((it) => {
          if (it.itemId === winId) winPayout += Number(it.amount || 0) * PAYOUT_RATE;
        });
      }

      if (winPayout > 0) {
        slip.status = 'won';
        roundTotalPayout += winPayout;
        slip.payout = winPayout;
        const uname = slip.username;
        if (uname) {
          let realBal = Number(state.users?.[uname]?.credit || 0);
          try {
            const uRes = await fetch(`${DB_BASE}/users_vip2/${encodeURIComponent(uname)}/bal.json`);
            const uBal = await uRes.json();
            if (uBal !== null && !isNaN(Number(uBal))) {
              realBal = Number(uBal);
            }
          } catch (e) {}

          const newBal = realBal + winPayout;
          if (!state.users[uname]) state.users[uname] = {};
          state.users[uname].credit = newBal;

          try {
            await fetch(`${DB_BASE}/users_vip2/${encodeURIComponent(uname)}/bal.json`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(newBal)
            });
          } catch (e) {}

          if (Array.isArray(state.creditLogs)) {
            state.creditLogs.unshift({
              username: uname,
              type: 'win',
              amount: winPayout,
              balanceAfter: newBal,
              note: `ถูกรางวัล งวดที่ #${currentRound}`,
              time: drawTime
            });
          }
        }
      } else {
        slip.status = 'lost';
        slip.payout = 0;
      }
    }
  }

  // 6. อัปเดตยอดกำไร ประวัติการออกรางวัล และขึ้นงวดใหม่
  const roundProfit = totalPool - roundTotalPayout;
  state.houseProfit = (state.houseProfit || 0) + roundProfit;
  state.lastResult = { round: currentRound, itemId: winId, time: drawTime };
  state.drawHistory.unshift({ round: currentRound, itemId: winId, time: drawTime });
  if (state.drawHistory.length > 20) {
    state.drawHistory = state.drawHistory.slice(0, 20);
  }
  state.round = currentRound + 1;
  state.isOpen = true;
  state.lastAutoDrawDate = todayKey;

  // 7. บันทึกกลับขึ้น Firebase
  const saveRes = await fetch(DATA_URL, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state)
  });

  if (saveRes.ok) {
    console.log(`ออกรางวัลสำเร็จ! งวดที่ #${currentRound} ออกหมายเลข #${winId} เวลา ${drawTime}`);
  } else {
    throw new Error('บันทึกข้อมูลลง Firebase ไม่สำเร็จ');
  }
}

runAutoDraw().catch((err) => {
  console.error(err);
  process.exit(1);
});
