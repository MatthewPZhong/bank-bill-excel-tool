'use strict';

// 平盘资金性质校验·造数据（只给测试用）：渠道、账号、单号、金额均为虚构。各函数按列名给值，返回存放格式的一行（见 cells.js）。
const D = require('../../src/backend/position-recon/fund-nature/definitions');
const { REPAIR_HEADERS } = require('../../src/backend/position-recon/definitions');

// 我负责 FX-HSBC（HSBC-SG）、FX-SCB（SCB-GB）；FX-UBS（UBS-LU）是别人的；其余渠道没有映射。
const CHANNELS = Object.freeze({ mine: ['FX-HSBC', 'FX-SCB'], assigned: ['FX-HSBC', 'FX-SCB', 'FX-UBS'], mapping: [
  { bank: 'HSBC', region: 'SG', fxChannel: 'FX-HSBC' }, { bank: 'SCB', region: 'GB', fxChannel: 'FX-SCB' }, { bank: 'UBS', region: 'LU', fxChannel: 'FX-UBS' }] });
const UBS = Object.freeze({ channel: 'UBS', region: 'LU' });

// 数值单元格；文本单元格直接写字符串。
const num = (value) => ({ v: Number(value), f: null, t: String(value) });
function rowOf(headers, values) {
  for (const key of Object.keys(values)) if (!headers.includes(key)) throw new Error(`没有这一列：${key}`);
  return headers.map((header) => values[header] ?? null);
}

let serial = 0;
// 银行流水：credit / debit 给数。
function bankRow({ channel = 'HSBC', region = 'SG', type = 'FundTransfer-out', currency = 'USD', credit = null, debit = null, recon = '', fee = null, fx = null, merchant = 'NET001',
  biz = `B${++serial}`, ...extra } = {}) {
  return rowOf(D.BANK_HEADERS, { BizId: biz, BillDate: '2026-12-01', Channel: channel, 地区: region, MerchantId: merchant, Currency: currency,
    'Credit Amount': credit === null ? null : num(credit), 'Debit Amount': debit === null ? null : num(debit), ReconciliationId: recon, FundType: type,
    'Extra Fee': fee === null ? null : num(fee), fxChannel: fx, ...extra });
}
// 网关原始调拨订单：pay / recv 写成「银行-开户地」。
function transferRow({ no, main = '', pay = 'HSBC-SG', recv = 'UBS-LU', out = ['USD', 1000], into = ['HKD', 7800], ...extra }) {
  const [payBank, payRegion] = pay.split('-');
  const [recvBank, recvRegion] = recv.split('-');
  return rowOf(D.TRANSFER_HEADERS, { 账期日期: '2026-12-01', 账单文件ID: 'F1', 付款银行: payBank, 付款账户名: `主体-${payRegion}-${payBank}-1001-${out[0]}`, 收款银行: recvBank,
    收款账户名: `主体-${recvRegion}-${recvBank}-2002-${into[0]}`, 主对账Id: main, 订单号: no, 付款币种: out[0], 付款金额: num(out[1]), 收款币种: into[0], 收款金额: num(into[1]), ...extra });
}
// 账单修复表：side 为 out / in。
function repairRow({ no, side, type = '1对1', ref, currency = side === 'out' ? 'USD' : 'HKD', amount = side === 'out' ? 1000 : 7800, result = '修复成功', origin = `O-${no}-${side}`,
  recon = `R${++serial}` }) {
  return rowOf(REPAIR_HEADERS, { 本地订单号: no, OriginBillSource: `gateway_fundTransfer-${side}`, Type: type, Reference: ref, Currency: currency, Amount: num(amount), 处理结果: result,
    OriginBillBizId: origin, ReconBillBizId: recon });
}
function mappingRow({ bank, region, fx, status = '启用', type = '清结算渠道映射' }) {
  return rowOf(D.MAPPING_HEADERS, { 主体: '主体', 映射换汇渠道: fx, 状态: status, 清结算渠道名: bank, 开户地: region, 映射类型: type });
}
// 金额：数写成数值单元格，文本照原样，没给为空。
const cellOf = (value) => (typeof value === 'number' ? num(value) : value);
const inboundRow = ({ recon, no = `IN-${recon}`, type = 'Inbound-VA', merchant = 'NET001', currency = 'USD', origin = 'USD', amount = null, originAmount = null }) => rowOf(D.INBOUND_HEADERS, { reconId: recon, orderNo: no,
  tradeType: type, merchantId: merchant, currency, originOutboundCurrency: origin, amount: cellOf(amount), originOutboundAmount: cellOf(originAmount) });
const outboundRow = ({ recon, no = `OUT-${recon}`, type = 'Outbound', merchant = 'NET001', currency = 'USD', origin = 'USD', originAmount = 100, debit = '', settle = '', diff = null, amount = null, debitAmount = null }) => rowOf(
  D.OUTBOUND_HEADERS, { 主对账id: recon, 业务单号: no, 交易类型: type, 账户号: merchant, 币种: currency, 原始币种: origin, 原始金额: originAmount === null ? null : num(originAmount),
    银行扣款币种: debit, 应结算币种: settle, 汇兑损益: diff === null ? null : num(diff), 金额: cellOf(amount), 银行扣款金额: cellOf(debitAmount) });
const payoutRow = ({ recon, no = `PAY-${recon}`, status = '付款成功', source = 'USD', target = 'USD', sourceAmount = null, targetAmount = null }) => rowOf(D.PAYOUT_HEADERS, { 渠道流水号: recon, 付款单号: no, 付款状态: status,
  源币种: source, 目标币种: target, 源金额: cellOf(sourceAmount), 目标金额: cellOf(targetAmount) });
// 一张 HSBC-SG 付 1000 USD、UBS-LU 收 7800 HKD 的调拨单（订单号 no，两边的 Reference 是 RO、RI）与修复表里的两行。
const fxTransfer = (no = 'T1', refs = ['RO', 'RI']) => ({ transfer: [transferRow({ no })], repair: [repairRow({ no, side: 'out', ref: refs[0] }), repairRow({ no, side: 'in', ref: refs[1] })] });

module.exports = { CHANNELS, UBS, fxTransfer, num, rowOf, bankRow, transferRow, repairRow, mappingRow, inboundRow, outboundRow, payoutRow };
