// 平盘对账数据匹配 smoke
//   资金口径：对账方式、日期范围与先近后远、含手续费的金额、买卖四个值、拆分与合并付款、重复付款、字段规则、只核对付款的渠道、不参与的平盘单、沿用以前批次、人工归组与取消；
//   配置校验与目录表。两个批次的文件直接写出来，走真实的运行、回导、确认。数据全部合成。
//   细分用例见 tests/unit/backend/position-recon/data-matching-*.test.js 与 tests/unit/main-process/position-match-*.test.js；
//   从前两步导入起的全流程见 scripts/integration/position-data-matching-pipeline.js。

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { methodOf, REASON } = require('../../src/backend/position-recon/data-matching/definitions');
const { defaultConfig, normalizeConfig, parseStoredConfig } = require('../../src/backend/position-recon/data-matching/config');
const { ensurePositionMatchSupport, ensurePositionReconSupport } = require('../../src/backend/database/migrations');
const { createPositionReconRepository } = require('../../src/backend/database/position-recon-repository');
const { P, F, order, writeoff, gateway, flow, runMatching, adjustMatching, confirmMatching, matchedRows, pairsOf, gapsOf } = require('../../tests/helpers/position-match-files');

async function runPositionDataMatchingSmokeTests() {
  let count = 0;
  const check = (label, actual, expected) => {
    count += 1;
    assert.deepStrictEqual(actual, expected, `[position-data-matching] ${label}`);
  };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'position-data-matching-smoke-'));
  const run = (data) => runMatching(directory, data);
  // 配对与不平：平盘单 边 流水；平盘单 边 原因；流水 原因。
  const outcome = (data) => { const result = run(data); return [pairsOf(result), gapsOf(result)]; };
  const idsOf = (result) => Object.fromEntries(matchedRows(result).map((row) => [row.order, row.id]));
  // 只核对付款的渠道，少写一边的数据。
  const payOnly = [{ channel: 'FX-A', method: '换汇下发类-逐笔核对' }];

  try {
    check('M1.1 对账方式：逐笔核对才核对，换汇下发只核对付款', ['银行账单类-逐笔核对', '换汇下发类-逐笔核对', '平盘账单类-汇总轧差核对', ''].map((text) => methodOf(text).sides.join('+')), ['sell+buy', 'sell', '', '']);
    check('M1.2 只核对付款的渠道，收款单独列、不算不平', outcome({ channels: payOnly, orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: ['USD', 100] }), flow({ biz: 'F2', buy: ['HKD', 780] })] }), [['P1 sell F1'], []]);

    // 默认的日期：当天精准，前后 14 天以内模糊，再远不配。平盘单都是 12-15 交割，流水按相差天数到。
    const gaps = [0, 7, 8, 14, 15, -1, -14, -15];
    const dated = run({ channels: payOnly, orders: gaps.map((gap, index) => order({ biz: `P${index}`, sell: ['USD', index + 1], settle: '12-15' })),
      flows: gaps.map((gap, index) => flow({ biz: `F${index}`, sell: ['USD', index + 1], bill: `12-${String(15 + gap).padStart(2, '0')}` })) });
    check('M2.1 命中的日期差与类型', matchedRows(dated).map(({ gap, hit }) => [gap, hit]), [[0, 'exact'], [7, 'fuzzy'], [8, 'fuzzy'], [14, 'fuzzy'], [-1, 'fuzzy'], [-14, 'fuzzy']]);
    check('M2.2 超出 14 天的进不平表', gapsOf(dated), ['P4 sell date-range', 'P7 sell date-range', 'F4 date-range', 'F7 date-range']);
    // SO-1 交割 12-01、拖到 12-21 才付；SO-2 交割 12-10、次日付。不能互相顶替成全部命中。
    check('M2.3 先近后远：迟付 20 天的留在不平表', outcome({ channels: payOnly, orders: [order({ biz: 'P1', settle: '12-01' }), order({ biz: 'P2', settle: '12-10' })], flows: [flow({ biz: 'F1', sell: ['USD', 100], bill: '12-11' }), flow({ biz: 'F2', sell: ['USD', 100], bill: '12-21' })] }),
      [['P2 sell F1'], ['P1 sell date-range', 'F2 date-range']]);

    const T1 = gateway('T1', ['USD', 100], ['HKD', 780]);
    const T2 = gateway('T2', ['USD', 100], ['HKD', 790]);
    check('M3.1 加手续费才相等的命中', outcome({ channels: payOnly, orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: ['USD', 98.5], fee: 1.5, link: T1 })] }), [['P1 sell F1'], []]);
    check('M3.2 不加手续费才相等的不配，归到手续费', outcome({ channels: payOnly, orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: ['USD', 100], fee: 1.5, link: T1 })] }), [[], [`P1 sell ${REASON.FEE}`, `F1 ${REASON.FEE}`]]);
    check('M3.3 卖出金额相同，靠另一边的金额分清', outcome({ orders: [order({ biz: 'P1', buy: ['HKD', 790] }), order({ biz: 'P2', buy: ['HKD', 780] })],
      flows: [flow({ biz: 'F1', sell: ['USD', 100], link: T1 }), flow({ biz: 'F2', buy: ['HKD', 780], link: T1 }), flow({ biz: 'F3', sell: ['USD', 100], link: T2 }), flow({ biz: 'F4', buy: ['HKD', 790], link: T2 })] }),
    [['P1 sell F3', 'P1 buy F4', 'P2 sell F1', 'P2 buy F2'], []]);

    const split = run({ channels: payOnly, orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: ['USD', 60], link: T1 }), flow({ biz: 'F2', sell: ['USD', 40], link: T1 })] });
    check('M4.1 一笔拆成两行', [pairsOf(split), gapsOf(split)], [['P1 sell F1', 'P1 sell F2'], []]);
    const joined = run({ channels: payOnly, orders: [order({ biz: 'P1', no: 'SO-9' }), order({ biz: 'P2', no: 'SO-3', sell: ['USD', 50], buy: ['HKD', 390] })], flows: [flow({ biz: 'F1', sell: ['USD', 150], link: [T1, gateway('T3', ['USD', 50], ['HKD', 390])] })] });
    check('M4.2 两张单合成一行：写同一个主对账ID，取业务订单号小的', [pairsOf(joined), idsOf(joined)], [['P1 sell F1', 'P2 sell F1'], { P1: 'SO-3', P2: 'SO-3' }]);
    check('M4.3 同一张网关单付了两次：只认一行', outcome({ channels: payOnly, orders: [order({ biz: 'P1' })], flows: [flow({ biz: 'F1', sell: ['USD', 100], link: T1 }), flow({ biz: 'F2', sell: ['USD', 100], link: T1, bill: '12-11' })] }), [['P1 sell F1'], [`F2 ${REASON.REPEAT}`]]);

    const twins = { channels: payOnly, orders: [order({ biz: 'P1', 'BankRef(SELL)': 'B2', settle: '12-10' }), order({ biz: 'P2', 'BankRef(SELL)': 'B1', settle: '12-11' })],
      flows: [flow({ biz: 'F1', sell: ['USD', 100], CustomerRef: 'B1', bill: '12-10' }), flow({ biz: 'F2', sell: ['USD', 100], CustomerRef: 'B2', bill: '12-11' })] };
    const base = defaultConfig();
    const ruled = { ...base, general: { ...base.general, rules: [{ side: 'sell', enabled: true, conditions: [{ featureValueId: '', field: 'CustomerRef', operator: '等于', orderField: 'BankRef(SELL)' }], lateDays: 14, earlyDays: 14 }] } };
    check('M5.1 没有字段规则时按日期配', outcome(twins), [['P1 sell F1', 'P2 sell F2'], []]);
    check('M5.2 有字段规则时先按规则配', outcome({ ...twins, config: normalizeConfig(ruled) }), [['P1 sell F2', 'P2 sell F1'], []]);

    const excluded = run({ channels: payOnly, orders: [order({ biz: 'P1', no: 'N1' }), order({ biz: 'P2', no: 'N2' }), order({ biz: 'P3', no: 'N3' }), order({ biz: 'P4', sell: ['CNY', 5], buy: ['CNH', 5] })],
      writeoffs: [writeoff({ no: 'N1', key: 'P1', hit: true }), writeoff({ no: 'N2', key: 'P2', done: true }), writeoff({ no: 'N3', key: 'P3' })], flows: [flow({ biz: 'F1', sell: ['USD', 100] })] });
    check('M6.1 已销账、以前已处理、买卖同币种的不参与，也不抢流水', [pairsOf(excluded), gapsOf(excluded), excluded.stats.orders.kinds], [['P3 sell F1'], [], { matching: 1, 'written-off': 1, processed: 1, 'same-currency': 1 }]);

    // 人工归组、取消，确认以后再运行。
    const data = { channels: payOnly, orders: [order({ biz: 'P1' }), order({ biz: 'P2', sell: ['USD', 7] }), order({ biz: 'P3', sell: ['USD', 5] })], flows: [flow({ biz: 'F1', sell: ['USD', 100] }), flow({ biz: 'F2', sell: ['USD', 6] }), flow({ biz: 'F3', sell: ['USD', 5] })] };
    const adjusted = await adjustMatching(run(data), [P('P2', 'M-1'), F('F2', 'M-1'), P('P3'), F('F3')]);
    const after = [['P1 sell F1', 'P2 sell F2'], [`P2 sell ${REASON.MANUAL_DIFF}`, `P3 sell ${REASON.MANUAL_CANCEL}`, `F3 ${REASON.MANUAL_CANCEL}`]];
    check('M7.1 归组后合计不等，差额留在不平表；取消的退回不平表', [pairsOf(adjusted), gapsOf(adjusted)], after);
    const batch = confirmMatching(adjusted, '2026-12v1');
    const again = run({ ...data, batches: [batch] });
    check('M7.2 确认后再运行：配对与主对账ID 照旧，取消过的不再配上', [pairsOf(again), idsOf(again)], [after[0], { P1: 'P1', P2: 'M-1' }]);
    check('M7.3 以前批次已配的流水，这次不会再配给同金额的新单', outcome({ channels: payOnly, orders: [order({ biz: 'P9' })], flows: [data.flows[0]], batches: [batch] }), [[], [`P9 sell ${REASON.TAKEN}`, `F1 ${REASON.PRIOR}`]]);

    check('M8.1 没存过配置用默认值，存坏了报错', [parseStoredConfig(null), (() => { try { parseStoredConfig('{"general":{}}'); return ''; } catch (error) { return error.code; } })()], [base, 'POSITION_RECON_CONFIG_INVALID']);
    const db = new DatabaseSync(':memory:');
    try {
      for (let time = 0; time < 2; time += 1) { ensurePositionReconSupport(db); ensurePositionMatchSupport(db); }
      const catalogs = ['position_recon', 'position_match'].map((prefix) => createPositionReconRepository(db, { prefix }));
      catalogs[1].confirmBatch({ period: '2026-12', version: 1, batchNo: '2026-12v1', channels: ['FX-A'], stats: {}, inputFingerprint: 'f', inputs: [], fileRelPath: 'batches/1.sqlite' }, '2026-12-25T00:00:00.000Z');
      check('M8.2 目录表可重复迁移，批次序号各编各的', catalogs.map((catalog) => [catalog.nextVersion('2026-12'), catalog.listBatches().length]), [[1, 0], [2, 1]]);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }

  console.log(`[position-data-matching] ${count}/${count} smoke tests passed`);
}

module.exports = { runPositionDataMatchingSmokeTests };
