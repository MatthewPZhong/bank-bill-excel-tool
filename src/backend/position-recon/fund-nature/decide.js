'use strict';

// 平盘资金性质校验·一行流水的去向（🔴 资金口径，spec §4.6–§4.8）。证据由调用方给：调拨（transfers.js）、订单（orders.js）、
// 账户（accounts.js）、自定义规则（config.js）；这里只按先后取用并定出写什么。
//   先后：不校验 → 对上的调拨单 → 是调拨单的流水、但没有对上 → 不认识的换汇写法 → FX-buy / FX-sell → 借贷方向 → 订单、账户 → 自定义规则 → 都没有
const { OUTCOME } = require('./definitions');
const { SOURCE, STATE, FAMILY_BY_KEY, DIRECTION, isTransfer } = require('./fund-types');
const { OWNER } = require('./channels');
const { CONCLUSION, CONCLUSION_LABELS } = require('./config');
const TRANSFER = require('./transfers').REASON;
const ORDER = require('./orders').REASON;
const ACCOUNT = require('./accounts').REASON;

const REASON = Object.freeze({
  ...TRANSFER, ...ORDER, ...ACCOUNT, TYPE: 'not-transfer-type', NO_TRANSFER: 'no-transfer', DIRECTION: 'direction', UNKNOWN_TYPE: 'unknown-type',
  RULES: 'rule-conflict', RULE_TYPE: 'rule-no-fx-type', DIFFERS: 'fx-channel-differs', NOT_FX: 'channel-without-fx'
});
// 待确认的原因，按确认框、待确认表里排列的先后。
const REASON_LABELS = Object.freeze({
  [REASON.MISMATCH]: '调拨单号对得上，但金额、币种或方向不符',
  [REASON.FEE]: '调拨单号对得上，差的是手续费',
  [REASON.TAKEN]: '调拨单已经对上别的流水，这一行可能重复',
  [REASON.BANK]: '渠道与调拨单的付款 / 收款银行不一致',
  [REASON.TYPE]: '对上了调拨单，但 FundType 不是对应方向的调拨',
  [REASON.MERGED]: '已合并的子账单 FundType 不一致',
  [REASON.MIXED]: '几张调拨单共用一行流水，结论不同',
  [REASON.MULTIPLE]: '主对账Id 对上不止一行流水',
  [REASON.NETTING]: '轧差合并，未自动处理',
  [REASON.REPAIR]: '账单修复表里的记录不能用来核对',
  [REASON.ORDER]: '调拨单本身有问题',
  [REASON.ACCOUNT_NAME]: '调拨单的账户名取不出开户地',
  [REASON.INITIATOR]: '调拨单找不到发起方',
  [REASON.NO_TRANSFER]: '没找到调拨单，不知道发起方',
  [REASON.PRIOR]: '在以前的批次里归了另一张调拨单',
  [REASON.MAPPING]: '渠道映射到不止一个换汇渠道',
  [REASON.DIFFERS]: '已有的换汇渠道与应填的不同',
  [REASON.NOT_FX]: '不换汇，但换汇渠道有值',
  [REASON.DIRECTION]: '借贷方向与 FundType 不符或判不出',
  [REASON.UNKNOWN_TYPE]: 'FundType 带 &FX 但不认识',
  [REASON.MERCHANT]: '大账号为空，不能核对订单',
  [REASON.STATUS]: '中台出金的付款状态不是付款成功',
  [REASON.UNDETERMINED]: '找到了订单，判不出是否换汇',
  [REASON.ORDERS]: '对上的几张订单结论不同',
  [REASON.FLOWS]: '一张订单对上几行流水，结论不同',
  [REASON.ACCOUNT]: '账户不止一个或有冲突',
  [REASON.RULES]: '几组自定义规则的结论相反',
  [REASON.RULE_TYPE]: '自定义规则判为换汇，但没有对应的换汇写法'
});
const DIRECTION_TEXT = Object.freeze({ [DIRECTION.CREDIT]: '是 Credit', [DIRECTION.DEBIT]: '是 Debit', [DIRECTION.DEBIT_ONLY_KNOWN]: '判不出方向（借贷两列都有金额，或有一列认不出）',
  [DIRECTION.UNKNOWN]: '判不出方向（借贷两列都没有金额，或都认不出）' });

const isFx = (state) => state === STATE.FX || state === STATE.UNKNOWN_FX;
// 没有可以核对的来源、也不是换汇值：不判定（自定义规则命中的除外）。
const notJudged = ({ family, state }) => !isFx(state) && (!family || family.source === SOURCE.NONE);

// flow：{ type（classifyType 的结果）, fundType, direction, fxChannel, skip }
// owner：流水所在渠道的归属（channels.js resolve）；transfer：matchTransfers 给这一行的结论，不是调拨单的流水为 undefined
// evidence()：订单或账户的结论 { kind, reason, text }，用到时才算；rules()：命中的自定义规则，没有为 null
// absent()：账单修复表里用这一行的单号、却不在调拨单里的订单号（只用于说明）
// outside：不在我的范围内、由我作为发起方回填的流水，只看调拨单。
// 返回 { outcome, reason, newType, newFx, basis, ruleConflict }；待确认、由发起方回填的 newType / newFx 是建议值，定不下来为空。
const TRANSFER_IN = FAMILY_BY_KEY.get('transfer-in');
function decideFlow({ flow, owner, transfer, evidence, rules, absent = () => [], outside = false }) {
  const { family, state } = flow.type;
  const result = (outcome, reason, basis, newType = '', newFx = '') => ({ outcome, reason, basis, newType, newFx, ruleConflict: false });
  const pending = (reason, basis, newType, newFx) => result(OUTCOME.PENDING, reason, basis, newType, newFx);
  const verified = (basis) => result(OUTCOME.VERIFIED, '', basis, flow.fundType, flow.fxChannel);
  const missed = (basis) => result(OUTCOME.MISSED, '', basis);
  const fxType = () => (isFx(state) ? flow.fundType : family.fx);

  // 换汇，应填 target。
  const toFx = (target, basis) => {
    if (flow.fxChannel && flow.fxChannel !== target) return pending(REASON.DIFFERS, `${basis}；应填「${target}」，原来已有「${flow.fxChannel}」`, fxType(), target);
    if (isFx(state) && flow.fxChannel === target) return verified(basis);
    return result(OUTCOME.CHANGED, '', basis, fxType(), target);
  };
  // 换汇，填流水自己所在渠道的换汇渠道。
  const toOwnFx = (basis) => (owner.owner === OWNER.CONFLICT
    ? pending(REASON.MAPPING, `${basis}；渠道「${owner.label}」映射到 ${owner.fxChannels.length} 个换汇渠道（${owner.fxChannels.join('、')}）`, fxType())
    : toFx(owner.fxChannel, basis));
  const toPlain = (basis) => {
    if (isFx(state)) return result(OUTCOME.CHANGED, '', basis, family.plain, '');
    return flow.fxChannel ? pending(REASON.NOT_FX, `${basis}；换汇渠道原来有值「${flow.fxChannel}」`, flow.fundType) : verified(basis);
  };
  // 订单、账户已有结论时，自定义规则相反也以订单、账户为准，只标出来（spec D11）。
  const noteRule = (decided, conclusion) => {
    const rule = outside ? null : rules();
    if (!rule || rule.conclusion === 'conflict' || rule.conclusion === conclusion) return decided;
    return { ...decided, ruleConflict: true, basis: `${decided.basis}；自定义规则第 ${rule.groups.join('、')} 组的结论相反，以这里为准` };
  };

  // 对上了订单、账户，却定不出是否换汇的：不按自定义规则改，命中的规则写进依据，它的结论作为建议值。
  const suggestByRule = (decided) => {
    const rule = rules();
    if (!rule || rule.conclusion === 'conflict') return decided;
    const suggestion = rule.conclusion === CONCLUSION.FX ? [fxType(), owner.owner === OWNER.CONFLICT ? '' : owner.fxChannel] : [isFx(state) ? family.plain : flow.fundType, ''];
    return { ...decided, basis: `${decided.basis}；自定义规则第 ${rule.groups.join('、')} 组判为${CONCLUSION_LABELS[rule.conclusion]}，已经对上的不按规则改，供参考`, newType: suggestion[0], newFx: suggestion[1] };
  };

  // 不校验：相信原有的 FundType，换汇值填本渠道（spec I1）。调拨类不在此列。
  if (flow.skip && !outside) return isFx(state) ? toOwnFx('这个 FundType 设为不校验，按原有 FundType 填') : result(OUTCOME.NONE, '', '');

  if (transfer && transfer.matched) {
    const wanted = FAMILY_BY_KEY.get(flow.direction === DIRECTION.DEBIT ? 'transfer-out' : 'transfer-in');
    if (family !== wanted) {
      const suggestion = transfer.kind === 'fx' || transfer.kind === 'initiator' ? [wanted.fx, transfer.fxChannel] : transfer.kind === 'plain' ? [wanted.plain] : [];
      // 渠道核对不了的，先要理清调拨单，原因写那个（spec I14）。
      return pending(transfer.reason === REASON.ACCOUNT_NAME ? transfer.reason : REASON.TYPE, `${transfer.basis}。但 FundType 是「${flow.fundType || '空'}」`, ...suggestion);
    }
    if (transfer.kind === 'pending') return pending(transfer.reason, transfer.basis);
    if (transfer.kind === 'plain') return noteRule(toPlain(transfer.basis), CONCLUSION.NO_FX);
    if (transfer.kind === 'fx') return noteRule(toFx(transfer.fxChannel, transfer.basis), CONCLUSION.FX);
    // 发起方是别人：已经填好且一致的算核对过，填了别的值的列出来，其余等发起方填。
    const settled = noteRule(toFx(transfer.fxChannel, transfer.basis), CONCLUSION.FX);
    return settled.outcome === OUTCOME.CHANGED ? { ...settled, outcome: OUTCOME.INITIATOR } : settled;
  }
  if (transfer) {
    const basis = isTransfer(family) ? transfer.basis : `${transfer.basis}。FundType 是「${flow.fundType || '空'}」，不是调拨`;
    // 像是由我作为发起方回填的收款：建议值是付款渠道的换汇渠道，不是这一行自己渠道的；定不下来就不给（spec I21）。
    const { text, fxChannel } = transfer.owed || {};
    return pending(transfer.reason, text ? `${basis}。${text}` : basis, ...(fxChannel ? [family === TRANSFER_IN ? fxType() : TRANSFER_IN.fx, fxChannel] : []));
  }

  if (state === STATE.UNKNOWN_FX) return pending(REASON.UNKNOWN_TYPE, `不认识「${flow.fundType}」`);
  if (family && family.source === SOURCE.SELF) return toOwnFx(`「${flow.fundType}」本身就是换汇，填本渠道`);
  const judged = !notJudged(flow.type);
  if (judged && family.directions && !family.directions.includes(flow.direction)) {
    return pending(REASON.DIRECTION, `「${flow.fundType}」应${DIRECTION_TEXT[family.directions[0]]} 的流水，这一行按金额${DIRECTION_TEXT[flow.direction]}`);
  }

  let why = '';
  if (isTransfer(family)) {
    const gone = absent();
    why = gone.length ? `账单修复表里这一行的单号属于订单 ${gone.slice(0, 3).join('、')}${gone.length > 3 ? ` 等 ${gone.length} 个` : ''}，但网关原始调拨订单里没有，请核对是否导全`
      : '调拨平盘对账单和网关原始调拨订单里都没找到这一行的单号';
  } else if (judged && family.source !== SOURCE.NONE) {
    const found = evidence();
    if (found.kind === 'pending') return suggestByRule(pending(found.reason, found.text));
    if (found.kind === 'fx') return noteRule(toOwnFx(found.text), CONCLUSION.FX);
    if (found.kind === 'plain') return noteRule(toPlain(found.text), CONCLUSION.NO_FX);
    why = found.text;
  }

  // 只有订单、账户都没对上的才按自定义规则定（spec D11）。
  const unknownInitiator = family === TRANSFER_IN;
  const rule = rules();
  if (rule) {
    const basis = `${why ? `${why}；` : ''}自定义规则第 ${rule.groups.join('、')} 组`;
    if (rule.conclusion === 'conflict') return pending(REASON.RULES, `${basis}的结论相反`);
    if (rule.conclusion === CONCLUSION.NO_FX) return toPlain(`${basis}判为不换汇`);
    if (!family) return pending(REASON.RULE_TYPE, `${basis}判为换汇，但「${flow.fundType || '空'}」没有对应的换汇写法`);
    if (!unknownInitiator) return toOwnFx(`${basis}判为换汇`);
    if (!isFx(state) || !flow.fxChannel) return pending(REASON.NO_TRANSFER, `${basis}判为换汇，但不知道发起方，换汇渠道定不下来`, family.fx);
    return missed(`${basis}判为换汇，换汇值和换汇渠道原来就有，不知道发起方，没法判断填得对不对`);
  }
  if (!judged) return result(OUTCOME.NONE, '', '');
  if (!isFx(state)) return missed(why);
  // 没找到订单，但原来就是换汇值：换汇渠道空着的填本渠道（spec I5）。调拨入账要填发起方的，不知道发起方就定不下来。
  if (unknownInitiator) return flow.fxChannel ? missed(why) : pending(REASON.NO_TRANSFER, `${why}，不知道发起方，换汇渠道定不下来`, flow.fundType);
  const filled = toOwnFx(why ? `${why}，按原有 FundType 填` : `「${flow.fundType}」没有可以核对的订单，按原有 FundType 填`);
  return filled.outcome === OUTCOME.VERIFIED && why ? missed(why) : filled;
}

// 不在 results 里的流水（没有要写的、也不用列出来的）是“不判定”还是“已核对”：回导调整动到它们时，按这个改行数。
const isUnjudged = (flow, rules) => (flow.skip ? !isFx(flow.type.state) : notJudged(flow.type) && !rules());

module.exports = { REASON, REASON_LABELS, isFx, decideFlow, isUnjudged };
