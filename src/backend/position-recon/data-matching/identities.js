'use strict';

// 平盘对账数据匹配·标识（纯函数，techdoc §5.1）：一对是经哪张网关单配上的，记在 pairs.identity。一张的就是它的 key（links.key）；几张单按合计配的是「sum:」加各单 key 的 JSON 数组；没有网关单的为空。
// 问「里面有没有某一张单」的都按 key 逐个比，不拆文字：单号里本来就可能有加号、冒号，拼起来会与另一张真的单相同。
const TRANSFER = 'transfer:';
const SUM = 'sum:';

const sumIdentity = (keys) => `${SUM}${JSON.stringify(keys)}`;
// 标识里的各张网关单。
const keysOf = (identity) => (identity === '' ? [] : identity.startsWith(SUM) ? JSON.parse(identity.slice(SUM.length)) : [identity]);
const hasTransfer = (identity) => keysOf(identity).some((key) => key.startsWith(TRANSFER));

// 在 SQL 里用（两个参数都是 SQL 片段）：标识里有没有这一张；标识里各张单的 key 列成一张表，列名 value。
const usesKey = (identity, key) => `CASE WHEN substr(${identity}, 1, ${SUM.length}) = '${SUM}' THEN EXISTS (SELECT 1 FROM json_each(substr(${identity}, ${SUM.length + 1})) e WHERE e.value = ${key}) ELSE ${identity} = ${key} END`;
const keysTable = (identity) => `json_each(CASE WHEN ${identity} = '' THEN '[]' WHEN substr(${identity}, 1, ${SUM.length}) = '${SUM}' THEN substr(${identity}, ${SUM.length + 1}) ELSE json_array(${identity}) END)`;

module.exports = { TRANSFER, SUM, sumIdentity, keysOf, hasTransfer, usesKey, keysTable };
