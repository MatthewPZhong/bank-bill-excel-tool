'use strict';

// 平盘资金性质校验·逐行扫描数据文件用的几个工具（运行、结果确认共用）。对账单可以有上千万行，都是边读边算。
const { typeKey, classifyType } = require('../../../backend/position-recon/fund-nature/fund-types');
const { channelLabel } = require('../../../backend/position-recon/fund-nature/channels');

// 按 keyOf 把相邻的行分组，逐组给出 [key, rows]。
function* groupRows(rows, keyOf) {
  let key;
  let group = null;
  for (const row of rows) {
    const next = keyOf(row);
    if (group && next === key) { group.push(row); continue; }
    if (group) yield [key, group];
    key = next;
    group = [row];
  }
  if (group) yield [key, group];
}
// 按行号升序的一串行，与主循环并行推进：take(seq) 取出这一行号的全部行。取完之后不再碰迭代器（Node 22 会从头重查）。
function follow(rows) {
  const iterator = rows[Symbol.iterator]();
  let current = iterator.next();
  return { take(seq) {
    const taken = [];
    while (!current.done && current.value.seq <= seq) { if (current.value.seq === seq) taken.push(current.value); current = iterator.next(); }
    return taken;
  } };
}

// 一份对账单的两个小字典：渠道编号 → 归属，FundType 编号 → 性质。
function readDictionaries(db, schema, index, compiled) {
  const channels = new Map(db.prepare(`SELECT id, name, region FROM ${schema}.bank_channels`).all().map((row) => [row.id, { ...index.resolve(row.name, row.region),
    label: channelLabel(row.name, row.region) }]));
  const types = new Map(db.prepare(`SELECT id, name FROM ${schema}.bank_types`).all().map((row) => [row.id, { name: row.name, type: classifyType(row.name), skip: compiled.skip.has(typeKey(row.name)) }]));
  return { channels, types };
}

module.exports = { groupRows, follow, readDictionaries };
