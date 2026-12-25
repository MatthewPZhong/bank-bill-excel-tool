'use strict';

// 平盘资金性质校验·人工调整（纯函数，🔴 资金口径；spec §4.9）。待确认表「调整资金性质」的每一行按 BizId 认行，只读处理方式、FundType、fxChannel：
//   处理方式为空      → 按这一行的 FundType、fxChannel 改；两项都与原值相同的不接受（看不出是忘了改还是要保持原值）
//   保持原值          → 不改。FundType 是换汇值而换汇渠道空着的不接受：换汇的流水必须有换汇渠道
//   由发起方回填      → 不改，等发起方填。只用于我的渠道里、发起方不是我的调拨入账
// 其余各列不读取：结果表除 FundType、fxChannel 外始终取原表的值。
const { ADJUST_ACTIONS, OUTCOME } = require('./definitions');
const { classifyType, canonicalType, typeKey } = require('./fund-types');
const { isFx } = require('./decide');

const ERROR_LIMIT = 200;
const KEPT = 'kept'; // 人工定为保持原值

// rows：[{ rowNumber, action, bizId, fundType, fxChannel }]（各列为文本，空行已剔除）
// flowOf(bizId)：这一行流水 { src, seq, scope, fundType, fxChannel, byMe }；不是我的范围内、也不由我回填的为 null。byMe：可能是它的调拨单全都由我发起，不能说成等别人回填
// enumValues：FundType 枚举模板的值；channels：分工表与映射里的换汇渠道（Set）
// 返回 { ok: true, adjustments: [{ src, seq, bizId, scope, outcome, oldType, oldFx, newType, newFx }] } 或 { ok: false, errorCount, errors }。
function parseAdjustments(rows, { flowOf, enumValues, channels }) {
  const errors = [];
  let errorCount = 0;
  const seen = new Map();
  const adjustments = [];
  const check = ({ rowNumber, action, bizId, fundType, fxChannel }) => {
    if (!bizId) return 'BizId 不能为空';
    if (seen.has(bizId)) return `BizId「${bizId}」与第 ${seen.get(bizId)} 行重复`;
    seen.set(bizId, rowNumber);
    if (!Object.values(ADJUST_ACTIONS).includes(action)) return `处理方式「${action}」不认识，请填「${ADJUST_ACTIONS.KEEP}」「${ADJUST_ACTIONS.INITIATOR}」，或留空表示按这一行改`;
    const flow = flowOf(bizId);
    if (!flow) return `BizId「${bizId}」不在本次运行的范围内（须在我的分工渠道里，或是由我作为发起方回填的流水）`;
    const type = classifyType(flow.fundType);
    const add = (outcome, newType, newFx) => {
      adjustments.push({ src: flow.src, seq: flow.seq, bizId, scope: flow.scope, outcome, oldType: flow.fundType, oldFx: flow.fxChannel, newType, newFx });
      return '';
    };
    if (action === ADJUST_ACTIONS.KEEP) {
      if (isFx(type.state) && !flow.fxChannel) return `BizId「${bizId}」的 FundType「${flow.fundType}」是换汇值、换汇渠道是空的，不能保持原值，请填 fxChannel`;
      return add(KEPT, flow.fundType, flow.fxChannel);
    }
    if (action === ADJUST_ACTIONS.INITIATOR) {
      if (flow.byMe) return `BizId「${bizId}」由你作为发起方回填，不能标「${ADJUST_ACTIONS.INITIATOR}」`;
      if (!type.family || type.family.key !== 'transfer-in') return `BizId「${bizId}」的 FundType 是「${flow.fundType || '空'}」，只有调拨入账能标「${ADJUST_ACTIONS.INITIATOR}」`;
      return add(OUTCOME.INITIATOR, type.family.fx, '');
    }
    if (!fundType && flow.fundType) return `BizId「${bizId}」的 FundType 不能为空`;
    // 须是认识的值；与原值是同一个 FundType 的沿用原来的写法。
    const known = canonicalType(fundType, enumValues);
    if (known === null && fundType) return `BizId「${bizId}」：不认识 FundType「${fundType}」`;
    const newType = typeKey(fundType) === typeKey(flow.fundType) ? flow.fundType : known;
    if (newType === flow.fundType && fxChannel === flow.fxChannel) return `BizId「${bizId}」的 FundType、fxChannel 都与原值相同；要保持原值请在处理方式里填「${ADJUST_ACTIONS.KEEP}」`;
    if (isFx(classifyType(newType).state)) {
      if (!fxChannel) return `BizId「${bizId}」：「${newType}」是换汇值，须填 fxChannel`;
      if (!channels.has(fxChannel)) return `BizId「${bizId}」：分工表和换汇渠道映射配置里都没有换汇渠道「${fxChannel}」`;
    } else if (fxChannel) return `BizId「${bizId}」：「${newType || '空'}」不是换汇值，fxChannel 须留空`;
    return add(OUTCOME.CHANGED, newType, fxChannel);
  };
  for (const row of rows) {
    const message = check(row);
    if (!message) continue;
    errorCount += 1;
    if (errors.length < ERROR_LIMIT) errors.push({ row: row.rowNumber, message });
  }
  return errorCount ? { ok: false, errorCount, errors } : { ok: true, adjustments };
}

module.exports = { KEPT, parseAdjustments };
