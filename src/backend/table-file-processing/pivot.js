'use strict';

// v3.2.33：表格文件数据处理的数透表——静态汇总：边读边累加，读完生成普通表格（不是 Excel 原生数透表）。
//   求和用精确十进制；空的行 / 列字段归「（空白）」；超出上限的数透表停止累加、不输出。
//   单元格额度按输出时展开的矩阵计（行键数 × 列值数 × 值字段数），不是按实际出现过的组合计：
//   输出要给每个行键补齐所有列值的格子，稀疏的数据展开后可能远大于出现过的组合数。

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
  let matchedRowCount = 0;
  let overflow = null;

  function drop(reason) {
    overflow = reason;
    budget.remaining += cellCount;
    cellCount = 0;
    rows = new Map();
    columnKeys = new Map();
  }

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
      }
    }
    let cells = entry.cells.get(columnKey);
    if (!cells) {
      cells = valueSpecs.map((spec) => (spec.agg === 'sum' ? new DecimalSum() : 0));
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

    const newTotals = () => valueSpecs.map((spec) => (spec.agg === 'sum' ? new DecimalSum() : 0));
    const addInto = (totals, cells) => {
      for (let index = 0; index < valueSpecs.length; index += 1) {
        if (valueSpecs[index].agg === 'sum') totals[index].add(cells[index].toString());
        else totals[index] += cells[index];
      }
    };
    const grandByColumn = new Map(sortedColumns.map((columnKey) => [columnKey, newTotals()]));
    const grandTotals = newTotals();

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
      const rowTotals = newTotals();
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

  return { accumulate, result, get overflowed() { return overflow !== null; } };
}

module.exports = { BLANK_LABEL, PIVOT_LIMITS, createPivotAccumulator, createPivotBudget };
