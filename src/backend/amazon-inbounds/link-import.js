'use strict';

// Amazon Inbounds单管理：回导关联表时，按（制单日期, 当天序号）与库内关联表比对（纯函数）。
//   v3.2.32 起序号（batchNo）按制单日期每天从 0001 起编，行的键是制单日期加序号（即 payment_id），下文的“号码”都指这个键。
//   v3.2.33 起关联表的「Batch #」列是文件后 6 位，不参与比对：序号由读取端从 Ref 取出（旧写法的行仍取自 Batch # 列）。
//   回导是整表替换（或只替换某一天，由调用方给出这一天的现有行）：文件里有、库里没有 → 新增；都有但字段不同 → 修改；
//   库里有、文件里没有 → 删除。
//   每行的来源（原始行、原始文件、制单批次）跟着 7 个业务列走，不跟着号码走：用户改号、删行后重新排号时，
//   行仍然挂在原来的原始行上。否则之后重新制单会给同一笔再编一个号，删除原始表也带不走它或带走别的行。
//   来源只在能唯一确定时才沿用；有多个候选时不按行序挑一个，而是整份拒绝，让用户先把这些行分开处理。

const { parseLinkRef, usdFromInr } = require('./values');

const LINK_FIELDS = Object.freeze([
  'fileName', 'storeName', 'amazonSellerId', 'statementNumber', 'shipmentNumber', 'payableInr',
  'approvedBy', 'approvedOn', 'batchDate', 'batchNo', 'fxRate', 'usd', 'sellerId', 'ref'
]);

const BUSINESS_FIELDS = Object.freeze([
  'storeName', 'amazonSellerId', 'statementNumber', 'shipmentNumber', 'payableInr', 'approvedBy', 'approvedOn'
]);
// 能看出是哪一笔的标识列；几行的标识列都相同时（同一张 Statement 的几笔）再加上 INR。
const IDENTITY_FIELDS = Object.freeze(['amazonSellerId', 'statementNumber', 'shipmentNumber']);
const IDENTITY_AND_AMOUNT_FIELDS = Object.freeze([...IDENTITY_FIELDS, 'payableInr']);
const NO_LINEAGE = Object.freeze({ rawRowId: null, rawFileId: null, runId: null });
const CONFLICT_LINE_MAX_BATCHES = 20;
const CONFLICT_KIND = Object.freeze({ RENUMBERED: 'renumbered', DETACHED: 'detached' });

function sameLinkRow(left, right) {
  return LINK_FIELDS.every((field) => left[field] === right[field]);
}

// 行的号码：制单日期-当天序号（与 payment_id 相同）。
function rowKey(row) {
  return `${row.batchDate}-${row.batchNo}`;
}

// 已脱离的原始行离开关联表时的号码；没有快照（或快照里没有号码）时为空串。
function lastPaymentId(snapshot) {
  return snapshot && snapshot.batchDate && snapshot.batchNo ? rowKey(snapshot) : '';
}

function businessKey(row) {
  return JSON.stringify(BUSINESS_FIELDS.map((field) => row[field]));
}

function lineageOf(row) {
  return { rawRowId: row.rawRowId ?? null, rawFileId: row.rawFileId ?? null, runId: row.runId ?? null };
}

// 文件里每一行该挂在哪条来源上。一条来源只给一行，证据分三层，前一层认定了的不再往下看：
//   1. 同号同内容：号码与 7 个业务列都没变，就是原来那一行，来源照旧（原来没有来源的仍然没有）。
//   2. 按内容：7 个业务列与某个候选相同。候选有两类——
//        现存行：关联表里还没被第 1 层认走的行（它的号码被改掉了，或原位置换了别的内容），不论有没有来源；
//        已脱离的原始行：已制单、但关联表里已经没有对应行的原始行。
//      有来源的候选按它的原始行留过痕的每一份写法认，不只现在的写法：同一笔在关联表里可能更正过金额（不止一次），
//      导回来的可能是较早导出的文件。已脱离的原始行另加原始表里的写法。
//      一行只有一个候选、这个候选也只对着这一行时，沿用它的来源（改号、删行后重新排号、把删掉的行恢复回来）；
//      候选全是没有来源的手工行时，这一行也没有来源（怎么配结果都一样）；其余情况说不清谁是谁，记为冲突。
//   3. 按号码：前两层都没有候选的行，如果它的号码上原来那一行有来源且没被别的行沿用，
//      按“同一行更正了业务列”处理，保留来源。标识列指着别的行的除外（misplacedRows）：那是号码换过，不是更正。
//   其余的行没有来源（手工新增）。
//   第 2 层必须整层做完再做第 3 层：号码会被复用（删掉末尾的行之后再制单），恢复回来的旧行、挪过来的手工行
//   都可能正好占着另一笔现在用的号，按号码兜底会把那一笔的来源错给它。第 2 层认不出来的旧写法同样会落到这里，
//   所以留过痕的写法要认全。
//   留过痕的写法可能是一次误改（把别的付款的内容贴到了这一行，后来又改回来），证据比现在的写法弱：
//     让给原位的——号码没变、标识列也是那一行现在的，就是那一行更正了别的列，不归旧写法相同的另一笔（yieldToHome）；
//     现在就是这个内容的另一条来源也没有去处时，说不清是哪一笔，整份拒绝（misplacedRows）。
function resolveLineage(current, incoming, detachedRawRows, formerWritings, outsideRows) {
  const currentByBatch = new Map(current.map((row) => [rowKey(row), row]));
  const resolved = new Map();
  const taken = new Set();
  const conflicts = [];

  for (const row of incoming) {
    const existing = currentByBatch.get(rowKey(row));
    if (existing && businessKey(existing) === businessKey(row)) {
      resolved.set(row, lineageOf(existing));
      taken.add(existing.id);
    }
  }

  // 第 2 层按 7 个业务列分组来做：业务列相同的行候选也相同，一组里行记一次、候选记一次，不逐行逐候选配对
  //   （上万条内容相同的手工行整体改号时，配对的数量是行数的平方）。一个候选有几份写法时会同时落在几个组里。
  const groups = new Map();
  for (const row of incoming) {
    if (resolved.has(row)) continue;
    const key = businessKey(row);
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { key, rows: [row], candidates: [], conflicted: false });
  }
  // 原始行留过痕的写法里，文件里有行对得上的那些（其余的用不上）。
  const formerKeys = new Map();
  for (const writing of formerWritings) {
    const key = businessKey(writing);
    if (!groups.has(key)) continue;
    const keys = formerKeys.get(writing.rawRowId);
    if (keys) keys.push(key);
    else formerKeys.set(writing.rawRowId, [key]);
  }
  // key：候选现在的写法；它因为别的写法进了某个组，就是靠留痕认出来的。writings：不靠留痕就有的写法（现在的；已脱离的为
  //   原始表里的与离开关联表时的）。
  const offer = (candidate, keys) => {
    for (const key of keys) {
      const group = groups.get(key);
      if (!group) continue;
      group.candidates.push(candidate);
      candidate.groups.push(group);
    }
  };
  for (const owner of current) {
    if (taken.has(owner.id)) continue;
    const hasSource = (owner.rawRowId ?? null) !== null;
    const key = businessKey(owner);
    const former = hasSource ? formerKeys.get(owner.rawRowId) : undefined;
    if (!former && !groups.has(key)) continue;
    offer({ owner, key, writings: [owner], paymentId: rowKey(owner), lineage: lineageOf(owner), hasSource, groups: [] }, new Set([key, ...(former || [])]));
  }
  for (const item of detachedRawRows) {
    // 原始表里的写法、它离开关联表时的写法，以及留过痕的其余写法。
    const key = businessKey(item);
    const { lastSnapshot } = item;
    const writings = lastSnapshot ? [item, lastSnapshot] : [item];
    const keys = new Set([...writings.map(businessKey), ...(formerKeys.get(item.rawRowId) || [])]);
    offer({
      owner: null,
      key,
      writings,
      paymentId: lastPaymentId(lastSnapshot),
      lineage: { rawRowId: item.rawRowId, rawFileId: item.rawFileId, runId: lastSnapshot ? lastSnapshot.runId ?? null : null },
      hasSource: true,
      groups: []
    }, keys);
  }

  const conflicted = new Set();
  // 只靠留过痕的旧写法认出来的行 → 它的候选：候选的 writings 里，标识列与 INR 没有一份与它相同。
  const viaFormer = new Map();
  let order = null;
  // 按各组第一行在文件里的先后处理，冲突也按这个顺序报出来。
  for (const group of groups.values()) {
    if (group.conflicted || !group.candidates.length) continue;
    if (group.candidates.every((candidate) => !candidate.hasSource)) {
      for (const row of group.rows) resolved.set(row, NO_LINEAGE);
      // 候选都是现存的手工行：它们的内容已经在这一组里找到去处，原来的号码上再出现的就是别的行了。
      for (const candidate of group.candidates) taken.add(candidate.owner.id);
      continue;
    }
    const [only] = group.candidates;
    if (group.rows.length === 1 && group.candidates.length === 1 && only.groups.length === 1) {
      resolved.set(group.rows[0], { ...only.lineage });
      if (only.owner) taken.add(only.owner.id);
      if (!hasIdentity(only.writings, group.rows[0], 1)) viaFormer.set(group.rows[0], only);
      continue;
    }
    // 把牵连到的组和候选一起找出来（一组对着多个候选、一组里有多行，或一个候选对着另一组），整个报出来。
    const involvedGroups = new Set([group]);
    const involved = new Set();
    const queue = [group];
    while (queue.length) {
      for (const candidate of queue.pop().candidates) {
        if (involved.has(candidate)) continue;
        involved.add(candidate);
        for (const other of candidate.groups) {
          if (involvedGroups.has(other)) continue;
          involvedGroups.add(other);
          queue.push(other);
        }
      }
    }
    if (!order) order = new Map(incoming.map((row, index) => [row, index]));
    const rows = [];
    for (const item of involvedGroups) {
      item.conflicted = true;
      for (const row of item.rows) {
        rows.push(row);
        conflicted.add(row);
      }
    }
    const owners = [...involved].filter((candidate) => candidate.owner);
    // 现存行是靠更正前的写法对上的：提示里说明白，否则用户在现有关联表里找不到“相同”的那一行。
    const byFormer = owners.some((candidate) => candidate.groups.some((item) => item.key !== candidate.key));
    conflicts.push({
      kind: owners.length ? CONFLICT_KIND.RENUMBERED : CONFLICT_KIND.DETACHED,
      batchNos: rows.sort((left, right) => order.get(left) - order.get(right)).map(rowKey),
      sourceBatchNos: owners.map((candidate) => rowKey(candidate.owner)).sort(),
      withDetached: [...involved].some((candidate) => !candidate.owner),
      ...(byFormer ? { viaFormer: true } : {})
    });
  }
  if (!conflicts.length) yieldToHome({ incoming, currentByBatch, resolved, taken, viaFormer });

  // 有冲突时整份已经拒绝，不用再看。
  const misplaced = conflicts.length ? new Map()
    : misplacedRows({
      rows: incoming.filter((row) => !resolved.has(row)), viaFormer, current, currentByBatch, taken, resolved, detachedRawRows, formerWritings, outsideRows
    });
  for (const row of incoming) {
    if (resolved.has(row) || conflicted.has(row) || misplaced.has(row)) continue;
    const existing = currentByBatch.get(rowKey(row));
    if (existing && !taken.has(existing.id) && (existing.rawRowId ?? null) !== null) {
      resolved.set(row, lineageOf(existing));
      taken.add(existing.id);
    }
  }

  // 按内容、按号码都认不出是原来哪一行的行。原位置上的手工行只改了业务列的不算：号码没变，还是那一行。
  //   业务列相同的几个手工行只有一部分挪走时，说不清挪走的是哪几个，第 2 层把它们都算作已有去处；留在原位又改了业务列的
  //   那一行因此也算认不出，同一天同一文件里正好有来源丢了时从严拒绝（分两次导入即可）。
  const unidentified = [];
  for (const row of incoming) {
    if (resolved.has(row)) continue;
    resolved.set(row, NO_LINEAGE);
    const existing = currentByBatch.get(rowKey(row));
    if (!conflicted.has(row) && !misplaced.has(row) && (!existing || taken.has(existing.id))) unidentified.push(row);
  }
  return { lineage: resolved, conflicts, misplaced, unidentified };
}

function groupByBatchNo(rows) {
  const groups = new Map();
  for (const row of rows) {
    const list = groups.get(row.batchNo);
    if (list) list.push(row);
    else groups.set(row.batchNo, [row]);
  }
  return groups;
}

// [标识列, 标识列加 INR]；下文的 level 就是这里的下标。
function identityKeys(row) {
  return [IDENTITY_FIELDS, IDENTITY_AND_AMOUNT_FIELDS].map((fields) => JSON.stringify(fields.map((field) => row[field])));
}

function hasIdentity(writings, row, level) {
  const key = identityKeys(row)[level];
  return writings.some((writing) => identityKeys(writing)[level] === key);
}

// 只靠旧写法认出来的行里，把更该留给原位的退回去（release/v3.2.33 审查第 1 轮），两种情形：
//   候选自己的号码上有一行，标识列是候选现在的——那一行才是它，这一行是另外多出来的；
//   这一行的号码上原来那一行，标识列现在就与它相同，而候选现在已不是这个标识列——是原来那一行更正了别的列。
//   只有旧写法也指着原位的两种说法分不出强弱（候选现在的标识列也与它相同），留给 misplacedRows 拒绝。
//   先全部看完再退，结果与行的先后无关。
function yieldToHome({ incoming, currentByBatch, resolved, taken, viaFormer }) {
  if (!viaFormer.size) return;
  const incomingByKey = new Map(incoming.map((row) => [rowKey(row), row]));
  const weakOwnerIds = new Set([...viaFormer.values()].filter((candidate) => candidate.owner).map((candidate) => candidate.owner.id));
  const settledRow = (row) => resolved.has(row) && !viaFormer.has(row);
  const settledOwner = (owner) => taken.has(owner.id) && !weakOwnerIds.has(owner.id);
  const yielded = [...viaFormer].filter(([row, { owner, writings }]) => {
    const ownRow = owner && incomingByKey.get(rowKey(owner));
    if (ownRow && ownRow !== row && !settledRow(ownRow) && hasIdentity([owner], ownRow, 0)) return true;
    const existing = currentByBatch.get(rowKey(row));
    return Boolean(existing) && existing !== owner && !settledOwner(existing) && hasIdentity([existing], row, 0) && !hasIdentity(writings, row, 0);
  });
  for (const [row, { owner }] of yielded) {
    resolved.delete(row);
    viaFormer.delete(row);
    if (owner) taken.delete(owner.id);
  }
}

// 按内容认不出、标识列却指着别的行的行（提交后 Codex 审查 P1，资金红线）。几行的号码互相换过或顺次挪动、业务列又都改过时，
//   每一行的号码上都还有原来的行，按号码兜底会把来源错挂给别的付款：只重新制单 a，导出的却是 b 的卖家与金额；
//   删除 a 的原始表，删掉的是 b。标识列只用来发现这种情形、整份拒绝，不用来替用户改挂来源。
//   rows 为按内容没认出来的行，viaFormer 为只靠留过痕的旧写法认出来的行（行 → 候选）。能对照的来源：还没被按内容认走的
//   现存行（含手工行）、已脱离的原始行，以及 outsideRows（只替换某一天时，其他日期的行）。
//   一条来源凭什么算“就是这一行”分三级（EVIDENCE），先比标识列，再比标识列加 INR。号码上原来那一行的标识列对得上，
//   就是那一行更正了别的列，占住它（把一笔拆成两行时，新加的那一行因此不算指着它）；另有还没去处的来源证据更强时按挪动算：
//     标识列都是现在的，INR 却与另一行相同（同一张 Statement 的几笔）；
//     这一行只是误改过成这样、现在已不是，而现在就是这个内容的另有其行（a 曾被误改成 b 的内容又改回来，之后删掉 a、
//     把 b 挪到 a 的号上；release/v3.2.33 审查第 1 轮 P1）。按旧写法认出来的（viaFormer）同样这么比。
//     只靠误改过的痕认的不占住那一行：别的行的标识列是它现在的，仍算指着它。
//   号码上原来那一行对不上的，标识列指着任何一条还没被占住的来源就是挪动。没有来源会错挂或丢失时不算：指着的是手工行、
//   已脱离的原始行，而自己的号码上也没有可沿用的来源（手工行改号；之前删掉的一笔改过内容再加回来，口径见 backlog B223）。
//   其他日期的行不在文件里，看不出它有没有去处，一律当作没有（同上 P1：把另一天的 a 改到这一天、占着 b 的号，
//   照收会把 b 的来源给它）。自己的号码上没有来源可错挂时，标识列与 INR 都相同才算——那是同一笔在两天各有一行；
//   只是标识列相同的不算（同一张 Statement 另一天补付）。确实是两笔的，用整张关联表回导。
//   返回 Map(行 → 它指着的来源，见 originView)。
const EVIDENCE = Object.freeze({
  NONE: 0,
  // 只是留过这样的痕，现在的标识列已经不同：多半是一次误改。
  TRACE: 1,
  // 标识列现在就相同，这个 INR 是它更正前的（只在比 INR 时出现）。
  FORMER_AMOUNT: 2,
  // 现在的写法就相同（已脱离的原始行：原始表里的写法，或离开关联表时的写法）。
  NOW: 3
});

function misplacedRows({ rows, viaFormer, current, currentByBatch, taken, resolved, detachedRawRows, formerWritings, outsideRows }) {
  const misplaced = new Map();
  if (!rows.length && !viaFormer.size) return misplaced;
  // 已经按内容有了去处的来源不用再看；只靠误改过的痕认的除外。
  const placed = [...resolved].filter(([row]) => !viaFormer.has(row) || hasIdentity(viaFormer.get(row).writings, row, 0));
  const placedRawRows = new Set(placed.map(([, item]) => item.rawRowId));
  const isPlaced = (owner) => taken.has(owner.id) && ((owner.rawRowId ?? null) === null || placedRawRows.has(owner.rawRowId));
  const { keysOf, originOf, sourceOfOwner } = openSources([...rows, ...viaFormer.keys()], {
    current: current.filter((owner) => !isPlaced(owner)),
    outsideRows,
    detachedRawRows: detachedRawRows.filter((item) => !placedRawRows.has(item.rawRowId)),
    formerWritings
  });
  const settle = (existing) => {
    const source = sourceOfOwner.get(existing.id);
    if (!source || source.settled) return;
    source.settled = true;
    for (const origin of source.origins) {
      for (let evidence = origin.sources.get(source); evidence > 0; evidence -= 1) origin.open[evidence][source.kind] -= 1;
    }
  };
  // 号码上原来那一行凭什么算就是这一行：[标识列, 标识列加 INR] 各一级。
  const evidenceAtHome = (row, existing) => [0, 1].map((level) => {
    if (!existing) return EVIDENCE.NONE;
    if (identityKeys(existing)[level] === keysOf.get(row)[level]) return EVIDENCE.NOW;
    return originOf(row, level).sources.get(sourceOfOwner.get(existing.id)) || EVIDENCE.NONE;
  });
  // 有没有证据比 [same, exact] 更强、还没有去处的来源；atStake：照收时这一行会沿用某条来源（会错挂）。
  const pointsElsewhere = (row, [same, exact], atStake, extra = null) => {
    const stronger = [
      [0, same + 1],
      // 标识列现在就相同时，只是误改过成这样的不算更强。
      [1, same === EVIDENCE.NOW ? Math.max(exact + 1, EVIDENCE.FORMER_AMOUNT) : exact + 1]
    ].find(([level, evidence]) => {
      if (evidence > EVIDENCE.NOW) return false;
      const { owned, other, outside } = originOf(row, level).open[evidence];
      return owned > 0 || (atStake && other + outside > 0) || (level === 1 && outside > 0);
    });
    if (stronger) misplaced.set(row, { ...originView(originOf(row, stronger[0]), stronger[1]), ...extra });
    return Boolean(stronger);
  };
  const hasSource = (existing) => Boolean(existing) && sourceOfOwner.has(existing.id) && (existing.rawRowId ?? null) !== null;

  // 标识列还是原来那一行现在的，先占住：INR 也没变的最先，其次是写回旧 INR 的、INR 是新的。每一步都先全部看完再占住，
  //   结果与行的先后无关。
  const restored = [];
  const corrected = [];
  const others = [];
  for (const row of rows) {
    const existing = currentByBatch.get(rowKey(row));
    const home = evidenceAtHome(row, existing);
    if (home[1] === EVIDENCE.NOW) settle(existing);
    else if (home[0] !== EVIDENCE.NOW) others.push([row, existing, home]);
    else (home[1] ? restored : corrected).push([row, existing, home]);
  }
  for (const step of [restored, corrected]) {
    step.filter(([row, existing, home]) => !pointsElsewhere(row, home, hasSource(existing))).forEach(([, existing]) => settle(existing));
  }
  for (const [row, { owner, writings, paymentId }] of viaFormer) {
    const existing = currentByBatch.get(rowKey(row));
    // 候选现在的标识列也与它相同时证据更强；但号码上另有一行也是这样的，说不清是那一行改了金额，还是候选写回了旧内容。
    const samePayment = hasIdentity(writings, row, 0) && (existing === owner || !existing || !hasIdentity([existing], row, 0));
    const evidence = samePayment ? [EVIDENCE.NOW, EVIDENCE.FORMER_AMOUNT] : [EVIDENCE.TRACE, EVIDENCE.TRACE];
    pointsElsewhere(row, evidence, true, { former: { paymentId, detached: !owner } });
  }
  for (const [row, existing, home] of others) pointsElsewhere(row, home, hasSource(existing));
  return misplaced;
}

// 把还没有去处的来源按标识列（[标识列, 标识列加 INR] 两层键）归在一起，只收 rows 里出现过的键。
//   origin.sources：来源 → 证据等级；origin.open[等级]：还没被占住、至少有这一级证据的来源数，分三类——
//   owned 有来源的现存行，other 手工行与已脱离的原始行，outside 其他日期的行。
function openSources(rows, { current, outsideRows, detachedRawRows, formerWritings }) {
  const origins = new Map();
  const keysOf = new Map();
  for (const row of rows) {
    const keys = identityKeys(row);
    keysOf.set(row, keys);
    for (const key of keys) {
      if (!origins.has(key)) origins.set(key, { sources: new Map(), open: Array.from({ length: EVIDENCE.NOW + 1 }, () => ({ owned: 0, other: 0, outside: 0 })), views: [] });
    }
  }
  const sourceOfOwner = new Map();
  const sourceOfRawRow = new Map();
  // writings 为现在的写法；留过的痕在后面补，同一条来源对同一个键只记证据最强的一次。
  const add = (source, rawRowId, writings) => {
    if ((rawRowId ?? null) !== null) sourceOfRawRow.set(rawRowId, source);
    for (const writing of writings) {
      const keys = identityKeys(writing);
      source.identities.add(keys[0]);
      record(source, keys, EVIDENCE.NOW);
    }
  };
  const record = (source, keys, evidence) => {
    for (const key of keys) {
      const origin = origins.get(key);
      if (!origin || origin.sources.has(source)) continue;
      origin.sources.set(source, evidence);
      source.origins.push(origin);
      for (let level = evidence; level > 0; level -= 1) origin.open[level][source.kind] += 1;
    }
  };
  const create = (kind, owner, paymentId) => ({ kind, owner, paymentId, identities: new Set(), origins: [], settled: false });
  for (const owner of current) {
    const source = create((owner.rawRowId ?? null) === null ? 'other' : 'owned', owner, rowKey(owner));
    sourceOfOwner.set(owner.id, source);
    add(source, owner.rawRowId, [owner]);
  }
  for (const owner of outsideRows) add(create('outside', owner, rowKey(owner)), owner.rawRowId, [owner]);
  for (const item of detachedRawRows) {
    const { lastSnapshot } = item;
    add(create('other', null, lastPaymentId(lastSnapshot)), item.rawRowId, lastSnapshot ? [item, lastSnapshot] : [item]);
  }
  for (const writing of formerWritings) {
    const source = sourceOfRawRow.get(writing.rawRowId);
    if (!source) continue;
    const keys = identityKeys(writing);
    record(source, keys, source.identities.has(keys[0]) ? EVIDENCE.FORMER_AMOUNT : EVIDENCE.TRACE);
  }
  return { keysOf, sourceOfOwner, originOf: (row, level) => origins.get(keysOf.get(row)[level]) };
}

// 至少有 evidence 级证据、还没被占住的那批来源；指着同一批来源的行共用一份清单，不逐行展开。
function originView(origin, evidence) {
  if (!origin.views[evidence]) {
    const open = [...origin.sources].filter(([source, level]) => !source.settled && level >= evidence).map(([source]) => source);
    const owners = open.filter((source) => source.owner && source.kind !== 'outside').map((source) => source.owner);
    const ownerIds = owners.map(rowKey);
    const detachedIds = open.filter((source) => !source.owner).map((source) => source.paymentId).filter(Boolean);
    origin.views[evidence] = {
      owners,
      ownersByBatchNo: groupByBatchNo(owners),
      ownerIds,
      detachedIds,
      outsideIds: open.filter((source) => source.kind === 'outside').map((source) => source.paymentId),
      lost: [...ownerIds, ...detachedIds]
    };
  }
  return origin.views[evidence];
}

// 现有关联表里有来源、但来源没有被文件里任何一行接走的行（删掉了，或号码上换成了别的内容）。
function lostSourceRows(current, incoming, lineage) {
  const keptRawRows = new Set();
  for (const row of incoming) {
    const rawRowId = lineage.get(row).rawRowId;
    if (rawRowId !== null) keptRawRows.add(rawRowId);
  }
  return current.filter((row) => (row.rawRowId ?? null) !== null && !keptRawRows.has(row.rawRowId));
}

// 拒绝的明细按行在文件里的先后列出。
function inFileOrder(found, incoming) {
  if (found.length < 2) return found;
  const order = new Map(incoming.map((row, index) => [row, index]));
  return found.sort((left, right) => order.get(left.row) - order.get(right.row));
}

// 一组里的 payment_id 很多时只列前几个，说明总数。
function batchList(batchNos) {
  if (batchNos.length <= CONFLICT_LINE_MAX_BATCHES) return batchNos.join('、');
  return `${batchNos.slice(0, CONFLICT_LINE_MAX_BATCHES).join('、')} 等 ${batchNos.length} 个`;
}

function conflictLine({ kind, batchNos, sourceBatchNos, withDetached, viaFormer }) {
  const rows = `payment_id ${batchList(batchNos)}`;
  if (kind === CONFLICT_KIND.RENUMBERED) {
    const also = withDetached ? '，也与之前从关联表删掉的行相同' : '，而 payment_id 都改过';
    const same = viaFormer ? ' 现在或更正前的内容相同' : ' 相同';
    return `${rows} 的 7 个业务列与现有关联表的 payment_id ${batchList(sourceBatchNos)}${same}${also}，无法确定各自对应哪一行`;
  }
  return `${rows} 的 7 个业务列与之前从关联表删掉的行相同，无法确定各自对应哪一行原始数据`;
}

// 改了制单日期、同时也改了业务列的行（v3.2.32 release 审查）。号码是“制单日期-当天序号”，改 Ref 里的日期就换了号码，
//   业务列也改过时按内容、按号码都认不出原来那一行：照收会把它当成没有来源的手工行，原来那一行的原始行随之脱离关联表，
//   之后重新制单会给同一笔再编一个号（v3.2.31 的号码只有全局流水，改日期不换号码，按号码兜底能认回来）。
//   这里找出这种情形：文件里新增或改过的一行没有来源，而现有关联表里有一行序号与它相同、日期不同、有来源，
//   这个来源又没有被文件里任何一行接走。说不清是“同一笔改了日期和业务列”还是“删掉一笔、另加一笔”，
//   整份拒绝，让用户分两次导入，不猜。原来那一行的号码可能被删掉，也可能还在文件里、换成了别的内容
//   （两天的同号行互换 Ref 里的日期、同时改其中一行的业务列：两行都算修改，没有新增和删除；PR #280 审查）。
//   lostRows 为 lostSourceRows 的结果，incoming 为文件行，sourceless 为其中新增或改过、没有来源的行（不含标识列指着别的行的）。
//   misplaced 为标识列指着别的行的行（misplacedRows）：指着的就是另一天的同序号行时也归在这里，提示先改日期。
//   返回 [{ row, lost: [丢了来源的同序号现有行], replaced: [其中号码仍在文件里的行] }]。
function redatedCorrections(lostRows, incoming, sourceless, misplaced) {
  const incomingKeys = new Set(incoming.map(rowKey));
  const entry = (row, lost) => ({ row, lost, replaced: lost.filter((item) => incomingKeys.has(rowKey(item))) });
  const sameNumberOtherDay = (row, byBatchNo) => (byBatchNo.get(row.batchNo) || []).filter((item) => item.batchDate !== row.batchDate);
  const found = [];
  for (const [row, origin] of misplaced) {
    const lost = sameNumberOtherDay(row, origin.ownersByBatchNo);
    if (lost.length) found.push(entry(row, lost));
  }
  const lostByBatchNo = groupByBatchNo(lostRows);
  for (const row of sourceless) {
    const lost = sameNumberOtherDay(row, lostByBatchNo);
    if (lost.length) found.push(entry(row, lost));
  }
  return found;
}

function redatedLine({ row, lost, replaced }) {
  const at = Number.isInteger(row.rowNumber) ? `第 ${row.rowNumber} 行 ` : '';
  const removed = lost.filter((item) => !replaced.includes(item));
  const sources = [
    ...(removed.length ? [`删掉的 payment_id ${removed.map(rowKey).join('、')}`] : []),
    ...(replaced.length ? [`换了内容的 payment_id ${replaced.map(rowKey).join('、')}`] : [])
  ];
  return `${at}payment_id ${rowKey(row)} 与${sources.join('、')} 的当天序号相同、制单日期不同，7 个业务列也不一样`;
}

// 改了当天序号、同时也改了业务列的行（v3.2.33）。以前「Batch #」列与 Ref 各写一遍序号，只改错一处读文件时就会被拒绝；
//   「Batch #」改为文件后 6 位之后，序号只在 Ref 里有一份，改错了没有别处可核对。业务列也改过时按内容、按号码都认不出
//   原来那一行，照收的后果与上面改日期相同：之后重新制单会给同一笔再编一个号，同一笔出现两次。
//   这里找出这种情形：文件里有一行认不出是原来哪一行，而同一天、同一个文件原来有一行的来源没有被任何一行接走。
//   与上面一样说不清是“改了号”还是“删掉一笔、另加一笔”，整份拒绝，让用户分两次导入。
//   两行互换序号、又改了其中一行业务列的也算（两行都是修改，没有新增和删除）。
//   标识列指着别的行的（misplaced，不限同一天、同一文件）更确定，一并归在这里。
//   返回 [{ row, lost, origin }]，lost 为丢了来源的 payment_id；同一文件（或指着同一批行）的各行共用一份，不逐行复制。
function renumberedCorrections(lostRows, unidentified, misplaced) {
  const found = [...misplaced].map(([row, origin]) => ({ row, lost: origin.lost, origin }));
  if (!lostRows.length || !unidentified.length) return found;
  const lostByFile = new Map();
  for (const row of lostRows) {
    for (const key of sourceFileKeys(row)) {
      const list = lostByFile.get(key);
      if (list) list.push(rowKey(row));
      else lostByFile.set(key, [rowKey(row)]);
    }
  }
  // Ref 后 6 位与 File Name 可能各对上一批行：两批都列出来，相同的组合只合并一次。
  const merged = new Map();
  for (const row of unidentified) {
    const keys = sourceFileKeys(row).filter((item) => lostByFile.has(item));
    if (!keys.length) continue;
    const combined = keys.join('\n');
    if (!merged.has(combined)) merged.set(combined, [...new Set(keys.flatMap((key) => lostByFile.get(key)))].sort());
    found.push({ row, lost: merged.get(combined) });
  }
  return found;
}

// 同一天里算“同一个文件”的依据：Ref 的文件后 6 位相同，或 File Name 相同（两处都可能被手工更正过；旧写法的 Ref 没有后 6 位）。
function sourceFileKeys(row) {
  const parsedRef = parseLinkRef(row.ref);
  return [
    ...(parsedRef && parsedRef.fileSuffix ? [JSON.stringify(['suffix', row.batchDate, parsedRef.fileSuffix])] : []),
    ...(row.fileName ? [JSON.stringify(['name', row.batchDate, row.fileName])] : [])
  ];
}

// 只替换某一天时，标识列指着其他日期现有行的行。返回 [{ row, origin }]。
function crossDateCorrections(misplaced) {
  return [...misplaced].filter(([, origin]) => origin.outsideIds.length && !origin.ownerIds.length).map(([row, origin]) => ({ row, origin }));
}

function crossDateLine({ row, origin }) {
  const at = Number.isInteger(row.rowNumber) ? `第 ${row.rowNumber} 行 ` : '';
  return `${at}payment_id ${rowKey(row)} 的 Amazon SellerID、StatementNumber、ShipmentNumber 与其他日期的 payment_id ${batchList(origin.outsideIds)} 相同，其他业务列却不同，无法确定是不是那一笔`;
}

function renumberedLine({ row, lost, origin }) {
  const at = Number.isInteger(row.rowNumber) ? `第 ${row.rowNumber} 行 ` : '';
  if (origin && origin.former) {
    const { paymentId, detached } = origin.former;
    const former = `${detached ? '之前从关联表删掉的行' : '现有关联表的'}${paymentId ? ` payment_id ${paymentId}` : ''}`;
    return `${at}payment_id ${rowKey(row)} 的 7 个业务列与${former} 更正前的内容相同，Amazon SellerID、StatementNumber、ShipmentNumber 又与 payment_id ${batchList(lost)} 现在的相同，无法确定是哪一笔`;
  }
  if (origin) {
    const targets = [
      ...(origin.ownerIds.length ? [`现有关联表的 payment_id ${batchList(origin.ownerIds)}`] : []),
      ...(origin.detachedIds.length ? [`之前从关联表删掉的 payment_id ${batchList(origin.detachedIds)}`] : [])
    ];
    return `${at}payment_id ${rowKey(row)} 的 Amazon SellerID、StatementNumber、ShipmentNumber 与${targets.join('、') || '之前从关联表删掉的行'} 相同，其他业务列却不同，无法确定是不是那一笔`;
  }
  return `${at}payment_id ${rowKey(row)} 认不出是现有关联表里的哪一行，而同一天、同一文件原来的 payment_id ${batchList(lost)} 在文件里找不到对应的行`;
}

// current：库内关联表行（含 id 与来源）；incoming：parseLinkFile 的行；detachedRawRows：已制单、但关联表里已没有对应行的
//   原始行（含 7 个业务列与离开关联表时的快照 lastSnapshot）；formerWritings：原始行在关联表里留过痕的写法
//   （rawRowId 与 7 个业务列）。各处的取值都已规整。
//   outsideRows：只替换某一天时其他日期的现有行（不参与新增、修改、删除，只用来核对有没有指着它们的行）。
//   added 与 modified[].after 带上解析出的来源（rawRowId、rawFileId、runId）。conflicts、crossDate、redated、renumbered
//   任何一个不为空时不能导入。
function diffLinkRows(current, incoming, detachedRawRows = [], formerWritings = [], outsideRows = []) {
  const currentByBatch = new Map(current.map((row) => [rowKey(row), row]));
  const { lineage, conflicts, misplaced, unidentified } = resolveLineage(current, incoming, detachedRawRows, formerWritings, outsideRows);
  const incomingBatches = new Set();
  const added = [];
  const modified = [];
  // 新增或改过、没有来源的行（标识列指着别的行的另外报）。
  const sourceless = [];
  let unchanged = 0;
  let usdMismatch = 0;

  for (const row of incoming) {
    incomingBatches.add(rowKey(row));
    if (usdFromInr(row.payableInr, row.fxRate) !== row.usd) usdMismatch += 1;
    const existing = currentByBatch.get(rowKey(row));
    if (existing && sameLinkRow(existing, row)) {
      unchanged += 1;
      continue;
    }
    const after = { ...row, ...lineage.get(row) };
    if ((after.rawRowId ?? null) === null && !misplaced.has(row)) sourceless.push(row);
    if (existing) modified.push({ id: existing.id, before: existing, after });
    else added.push(after);
  }
  const removed = current.filter((row) => !incomingBatches.has(rowKey(row)));
  // 只在没有来源冲突时再看：有冲突时整份已经拒绝。标识列已经说明被哪一行指着的来源，不再算给别的行。
  const pointed = new Set([...new Set([...misplaced.values()].map((origin) => origin.owners))].flatMap((owners) => owners.map((owner) => owner.id)));
  const lostRows = conflicts.length ? [] : lostSourceRows(current, incoming, lineage).filter((row) => !pointed.has(row.id));
  const redated = inFileOrder(redatedCorrections(lostRows, incoming, sourceless, misplaced), incoming);
  const crossDate = inFileOrder(crossDateCorrections(misplaced), incoming);
  const reported = new Set([...redated, ...crossDate].map((item) => item.row));
  const renumbered = inFileOrder(renumberedCorrections(lostRows, unidentified, new Map([...misplaced].filter(([row]) => !reported.has(row)))), incoming);

  return {
    added,
    modified,
    removed,
    unchanged,
    usdMismatch,
    conflicts,
    conflictLines: conflicts.map(conflictLine),
    crossDate,
    crossDateLines: crossDate.map(crossDateLine),
    redated,
    redatedLines: redated.map(redatedLine),
    renumbered,
    renumberedLines: renumbered.map(renumberedLine),
    summary: {
      currentRows: current.length,
      incomingRows: incoming.length,
      added: added.length,
      modified: modified.length,
      removed: removed.length,
      unchanged,
      usdMismatch
    }
  };
}

// 按日期回导时（只替换 scopeRows 所在的这一天），文件里新写进这一天的业务内容——新增的行，或改了 7 个业务列的行——
//   与其他日期现有的行相同。其他日期那一行不在替换范围里、不会被删：照收就是同一笔在两天各有一行；它的原始行还挂在
//   那一行上，新行也认不到来源，之后重新制单会给这一笔再编一个号。跨日期挪行须整表回导（同一份文件里删掉原来那一行）。
//   这一天原本就与其他日期重复、这次没改的行不算。
//   其他日期的行按它的原始行留过痕的每一份写法比（formerWritings，同 diffLinkRows），不只现在的写法：导回的可能是
//   较早导出的文件，行里是那一笔更正之前的写法。这一行不在比对范围里，认不出来就会按号码沿用这一天别的行的来源。
//   返回 [{ row, other, viaFormer }]，other 为其他日期里内容相同的第一行；viaFormer 为靠更正前的写法对上的。
function crossDateDuplicates(scopeRows, incoming, otherRows, formerWritings = []) {
  const others = new Map();
  const otherByRawRow = new Map();
  for (const row of otherRows) {
    const key = businessKey(row);
    if (!others.has(key)) others.set(key, { other: row, viaFormer: false });
    if ((row.rawRowId ?? null) !== null) otherByRawRow.set(row.rawRowId, row);
  }
  for (const writing of formerWritings) {
    const other = otherByRawRow.get(writing.rawRowId);
    if (!other) continue;
    const key = businessKey(writing);
    if (!others.has(key)) others.set(key, { other, viaFormer: true });
  }
  if (!others.size) return [];
  const scopeByKey = new Map(scopeRows.map((row) => [rowKey(row), row]));
  const found = [];
  for (const row of incoming) {
    const key = businessKey(row);
    const match = others.get(key);
    if (!match) continue;
    const existing = scopeByKey.get(rowKey(row));
    if (existing && businessKey(existing) === key) continue;
    found.push({ row, ...match });
  }
  return found;
}

module.exports = {
  LINK_FIELDS,
  crossDateDuplicates,
  diffLinkRows
};
