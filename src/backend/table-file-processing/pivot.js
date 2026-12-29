'use strict';

// v3.2.33：表格文件数据处理的数透表——静态汇总：边读边累加，读完生成普通表格（不是 Excel 原生数透表）。
//   求和用精确十进制；空的行 / 列字段归「（空白）」；超出上限的数透表停止累加、不输出。
//   单元格额度按输出时展开的矩阵计（行键数 × 列值数 × 值字段数），不是按实际出现过的组合计：
//   输出要给每个行键补齐所有列值的格子，稀疏的数据展开后可能远大于出现过的组合数。
//   多线程时各线程只累计自己那一块（createPivotPart），再按块的先后并进总表（mergePivotParts），结果与逐行累加相同。

const { DecimalSum } = require('../biz-op-check/decimal');
const { detachString } = require('../file-service/common');
const { compositeKey, decimalForSum, significantDigits } = require('./cell-text');
const { compareNatural } = require('./natural-sort');

const BLANK_LABEL = '（空白）';
const PIVOT_LIMITS = Object.freeze({
  rowKeys: 50000,
  columnKeys: 100,
  cellsPerPivot: 300000,
  cellsPerRun: 1000000
});
const AGG_LABELS = Object.freeze({ sum: '求和', count: '计数' });

const NO_LIMITS = Object.freeze({ rowKeys: Infinity, columnKeys: Infinity, cellsPerPivot: Infinity });

// 累计时大约占多少内存（按实测取整）：每个行键一份键与标签（文字按两字节一个字符、各存一份算），展开后的每格一份累计。
const ROW_KEY_BYTES = 170;
const KEY_CHARACTER_BYTES = 4;
const CELL_BYTES = 24;

function createPivotBudget(totalCells = PIVOT_LIMITS.cellsPerRun) {
  return { remaining: totalCells };
}

function compileFilter(filter, columnOf) {
  const column = columnOf(filter.field);
  const values = new Set(filter.values);
  switch (filter.op) {
    case 'eq':
    case 'in':
      return (row) => values.has(row.text(column));
    case 'ne':
      return (row) => !values.has(row.text(column));
    case 'empty':
      return (row) => row.text(column) === '';
    case 'notEmpty':
      return (row) => row.text(column) !== '';
    default:
      throw new Error(`未知的筛选方式：${filter.op}`);
  }
}

/**
 * pivot：flow-config 规整后的一个数透表；columnOf(field) 返回字段所在列；budget：一次运行内全部累加器共用。
 * accumulate(row)：row.text(column) 给去首尾空格的文本值，row.cell(column) 给单元格。
 */
const MIN_EXCEL_NUMBER = 2 ** -1022;

function createPivotAccumulator(pivot, columnOf, budget = createPivotBudget(), limits = PIVOT_LIMITS) {
  const rowColumns = pivot.rowFields.map(columnOf);
  const columnColumn = pivot.columnField ? columnOf(pivot.columnField) : -1;
  const valueSpecs = pivot.valueFields.map((value) => ({ ...value, column: columnOf(value.field) }));
  const filters = pivot.filters.map((filter) => compileFilter(filter, columnOf));
  const nonNumeric = new Map();
  let rows = new Map();
  // 出现过的列值 → 留存用的那一份（见 newRow 处）。
  let columnKeys = new Map();
  let cellCount = 0;
  let keyLength = 0; // 全部行键的字符数
  let matchedRowCount = 0;
  let overflow = null;

  function drop(reason) {
    overflow = reason;
    budget.remaining += cellCount;
    cellCount = 0;
    keyLength = 0;
    rows = new Map();
    columnKeys = new Map();
  }

  const newCells = () => valueSpecs.map((spec) => (spec.agg === 'sum' ? new DecimalSum() : 0));

  function accumulate(row) {
    if (overflow) return;
    for (const filter of filters) if (!filter(row)) return;
    matchedRowCount += 1;

    const rowKey = compositeKey(row, rowColumns);
    let entry = rows.get(rowKey);
    const columnKey = columnColumn < 0 ? '' : row.text(columnColumn);
    const newRow = !entry;
    const newColumn = !columnKeys.has(columnKey);
    if (newRow || newColumn) {
      if (newRow && rows.size >= limits.rowKeys) return drop(`行字段的不同取值超过 ${limits.rowKeys} 个`);
      if (newColumn && columnKeys.size >= limits.columnKeys) return drop(`列字段的不同取值超过 ${limits.columnKeys} 个`);
      const expanded = (rows.size + (newRow ? 1 : 0)) * (columnKeys.size + (newColumn ? 1 : 0)) * valueSpecs.length;
      if (expanded > limits.cellsPerPivot) return drop(`汇总结果超过 ${limits.cellsPerPivot} 个单元格`);
      const growth = expanded - cellCount;
      if (budget.remaining < growth) return drop('本次运行的数透表合计占用超过上限');
      budget.remaining -= growth;
      cellCount = expanded;
      // 要留到最后的键与标签另存一份：读到的值可能只是整块文件内容（csv 每块 1 MiB）里的一段，直接留着，
      //   那一整块也会一起留在内存里，大文件会因此占满内存。
      if (newColumn) columnKeys.set(detachString(columnKey), detachString(columnKey));
      if (newRow) {
        entry = { labels: rowColumns.map((column) => detachString(row.text(column))), cells: new Map() };
        rows.set(detachString(rowKey), entry);
        keyLength += rowKey.length;
      }
    }
    let cells = entry.cells.get(columnKey);
    if (!cells) {
      cells = newCells();
      entry.cells.set(columnKeys.get(columnKey), cells);
    }
    for (let index = 0; index < valueSpecs.length; index += 1) {
      const spec = valueSpecs[index];
      const text = row.text(spec.column);
      if (spec.agg === 'count') {
        if (text !== '') cells[index] += 1;
        continue;
      }
      const decimal = decimalForSum(row.cell(spec.column), text);
      if (decimal === '') continue;
      if (decimal === null) {
        nonNumeric.set(spec.field, (nonNumeric.get(spec.field) || 0) + 1);
        continue;
      }
      cells[index].add(decimal);
    }
    return undefined;
  }

  // 目前累计的内容，写成可以交给别的线程的样子；行、列取值都按首次出现的先后。
  function exportPart() {
    return {
      matchedRowCount,
      columnKeys: [...columnKeys.keys()],
      rows: [...rows].map(([rowKey, entry]) => [
        rowKey, entry.labels, [...entry.cells].map(([columnKey, cells]) => [columnKey, cells.map((cell) => (typeof cell === 'number' ? cell : cell.toString()))])
      ]),
      nonNumeric: [...nonNumeric]
    };
  }

  // 并入 part 之后多占的格数；本表会因此超限时为 Infinity。
  function growthOf(part) {
    if (overflow) return 0;
    let rowCount = rows.size;
    for (const [rowKey] of part.rows) if (!rows.has(rowKey)) rowCount += 1;
    let columnCount = columnKeys.size;
    for (const columnKey of part.columnKeys) if (!columnKeys.has(columnKey)) columnCount += 1;
    const expanded = rowCount * columnCount * valueSpecs.length;
    if (rowCount > limits.rowKeys || columnCount > limits.columnKeys || expanded > limits.cellsPerPivot) return Infinity;
    return expanded - cellCount;
  }

  function merge(part) {
    if (overflow) return;
    const growth = growthOf(part);
    budget.remaining -= growth;
    cellCount += growth;
    matchedRowCount += part.matchedRowCount;
    for (const columnKey of part.columnKeys) if (!columnKeys.has(columnKey)) columnKeys.set(columnKey, columnKey);
    for (const [rowKey, labels, partCells] of part.rows) {
      let entry = rows.get(rowKey);
      if (!entry) { entry = { labels, cells: new Map() }; rows.set(rowKey, entry); keyLength += rowKey.length; }
      for (const [columnKey, values] of partCells) {
        let cells = entry.cells.get(columnKey);
        if (!cells) { cells = newCells(); entry.cells.set(columnKeys.get(columnKey), cells); }
        for (let index = 0; index < values.length; index += 1) {
          if (valueSpecs[index].agg === 'sum') cells[index].add(values[index]);
          else cells[index] += values[index];
        }
      }
    }
    for (const [field, count] of part.nonNumeric) nonNumeric.set(field, (nonNumeric.get(field) || 0) + count);
  }

  function result() {
    const base = {
      sheetName: pivot.sheetName,
      matchedRowCount,
      nonNumeric: [...nonNumeric].map(([field, count]) => ({ field, count }))
    };
    if (overflow) return { ...base, status: 'overflow', reason: overflow, rows: [], longSums: 0 };

    let longSums = 0;
    const outputValue = (spec, cell) => {
      if (spec.agg === 'count') return cell;
      const canonical = cell.toString();
      if (significantDigits(canonical) > 15) { longSums += 1; return canonical; }
      const numeric = Number(canonical);
      // 写成数字后读回来不是原值的极端值（如 1e-400 变成 0、3e-324 变成 5e-324）保留十进制文本；
      //   小于 Excel 能表示的最小正数（2^-1022）的非零值同样保留文本。
      if (!Number.isFinite(numeric) || (numeric !== 0 && Math.abs(numeric) < MIN_EXCEL_NUMBER) || decimalForSum(null, String(numeric)) !== canonical) { longSums += 1; return canonical; }
      return numeric;
    };
    const label = (text) => (text === '' ? BLANK_LABEL : text);
    const valueLabel = (spec) => `${AGG_LABELS[spec.agg]}：${spec.field}`;
    const sortedColumns = [...columnKeys.keys()].sort(compareNatural);
    const hasColumns = columnColumn >= 0;
    const single = valueSpecs.length === 1;

    const header = pivot.rowFields.slice();
    if (hasColumns) {
      for (const columnKey of sortedColumns) {
        for (const spec of valueSpecs) header.push(single ? label(columnKey) : `${label(columnKey)} ${valueLabel(spec)}`);
      }
      for (const spec of valueSpecs) header.push(single ? `合计（${valueLabel(spec)}）` : `合计 ${valueLabel(spec)}`);
    } else {
      for (const spec of valueSpecs) header.push(valueLabel(spec));
    }

    const addInto = (totals, cells) => {
      for (let index = 0; index < valueSpecs.length; index += 1) {
        if (valueSpecs[index].agg === 'sum') totals[index].add(cells[index].toString());
        else totals[index] += cells[index];
      }
    };
    const grandByColumn = new Map(sortedColumns.map((columnKey) => [columnKey, newCells()]));
    const grandTotals = newCells();

    const sortedRows = [...rows.values()].sort((left, right) => {
      for (let index = 0; index < left.labels.length; index += 1) {
        const order = compareNatural(left.labels[index], right.labels[index]);
        if (order !== 0) return order;
      }
      return 0;
    });
    const table = [header];
    for (const entry of sortedRows) {
      const line = entry.labels.map(label);
      const rowTotals = newCells();
      for (const columnKey of sortedColumns) {
        const cells = entry.cells.get(columnKey);
        if (!cells) {
          if (hasColumns) for (let index = 0; index < valueSpecs.length; index += 1) line.push(null);
          continue;
        }
        addInto(rowTotals, cells);
        addInto(grandByColumn.get(columnKey), cells);
        if (hasColumns) valueSpecs.forEach((spec, index) => line.push(outputValue(spec, cells[index])));
      }
      addInto(grandTotals, rowTotals);
      valueSpecs.forEach((spec, index) => line.push(outputValue(spec, rowTotals[index])));
      table.push(line);
    }
    if (pivot.totalRow) {
      const line = pivot.rowFields.map((_field, index) => (index === 0 ? '总计' : ''));
      if (hasColumns) {
        for (const columnKey of sortedColumns) {
          valueSpecs.forEach((spec, index) => line.push(outputValue(spec, grandByColumn.get(columnKey)[index])));
        }
      }
      valueSpecs.forEach((spec, index) => line.push(outputValue(spec, grandTotals[index])));
      table.push(line);
    }
    return { ...base, status: 'ok', reason: '', rows: table, longSums };
  }

  return {
    accumulate,
    exportPart,
    growthOf,
    merge,
    result,
    get overflowed() { return overflow !== null; },
    // 估算目前占用的内存；输出成表格时大约有多少格（不含合计）。
    get byteSize() { return rows.size * ROW_KEY_BYTES + keyLength * KEY_CHARACTER_BYTES + cellCount * CELL_BYTES; },
    get outputCellCount() { return rows.size * rowColumns.length + cellCount; }
  };
}

// 只累计一块数据，不设上限；会不会超限由并入总表的一方判断。
function createPivotPart(pivot, columnOf) {
  return createPivotAccumulator(pivot, columnOf, createPivotBudget(Infinity), NO_LIMITS);
}

/**
 * 把同一块数据在各输出里的累计结果并进各自的总表。targets：[{ accumulator, part }]，共用 budget。
 * 整块并入都不会触发上限时返回 true；否则什么都不改、返回 false：触发上限的是哪一行、先停下的是哪张表，
 * 只有逐行累加才说得准，由调用方把这一块逐行重放。
 */
function mergePivotParts(targets, budget) {
  let growth = 0;
  for (const { accumulator, part } of targets) growth += accumulator.growthOf(part);
  if (growth > budget.remaining) return false;
  for (const { accumulator, part } of targets) accumulator.merge(part);
  return true;
}

module.exports = { BLANK_LABEL, PIVOT_LIMITS, createPivotAccumulator, createPivotBudget, createPivotPart, mergePivotParts };
