const SPARSE_HISTORY_MIN_HOURS = 1;

export function shouldUseSparseHistorySampling(queryHours) {
  return queryHours > SPARSE_HISTORY_MIN_HOURS;
}

function buildSampleJsonExpression(tableName, jsonColumns, sampleOrder, { hasServerId = false, hasMinId = false } = {}) {
  const lowerBound = hasMinId ? 'MAX(ranges.start_id, ?)' : 'ranges.start_id';
  const serverFilter = hasServerId ? '\n      AND server_id = ?' : '';
  return `(
    SELECT json_object(${jsonColumns})
    FROM ${tableName}
    WHERE id >= ${lowerBound}
      AND id < ranges.end_id${serverFilter}
    ORDER BY id ${sampleOrder}
    LIMIT 1
  )`;
}

export function buildSparseHistoryQuery({
  columns,
  queryStart,
  queryEnd,
  firstRangeEnd,
  intervalMs,
  idPrefix,
  oldTableExists,
  tableBoundary,
  sampleOrder = 'ASC',
  serverId = null,
  minId = null
}) {
  const columnList = columns.split(',').map(column => column.trim()).filter(Boolean);
  const jsonColumns = ['timestamp', ...columnList]
    .flatMap(column => [`'${column}'`, column])
    .join(', ');
  const normalizedSampleOrder = String(sampleOrder).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
  const normalizedServerId = serverId !== null && serverId !== undefined && String(serverId).trim() !== ''
    ? String(serverId)
    : null;
  const numericMinId = minId !== null && minId !== undefined ? Number(minId) : NaN;
  const hasMinId = Number.isFinite(numericMinId) && numericMinId > 0;
  const hasServerId = normalizedServerId !== null;
  const sampleOptions = { hasServerId, hasMinId };
  const sampleBindValues = [];
  if (hasMinId) sampleBindValues.push(numericMinId);
  if (hasServerId) sampleBindValues.push(normalizedServerId);

  const bindValues = [
    queryStart,
    firstRangeEnd,
    intervalMs,
    queryEnd,
    queryEnd,
    idPrefix,
    idPrefix
  ];
  const currentSample = buildSampleJsonExpression('metrics_history', jsonColumns, normalizedSampleOrder, sampleOptions);
  let sampleExpression = currentSample;

  if (oldTableExists) {
    const oldSample = buildSampleJsonExpression('metrics_history_old', jsonColumns, normalizedSampleOrder, sampleOptions);
    if (normalizedSampleOrder === 'DESC') {
      sampleExpression = `COALESCE(
        CASE WHEN ranges.range_end > ? THEN ${currentSample} END,
        CASE WHEN ranges.range_start < ? THEN ${oldSample} END
      )`;
      bindValues.push(tableBoundary, ...sampleBindValues, tableBoundary, ...sampleBindValues);
    } else {
      sampleExpression = `COALESCE(
        CASE WHEN ranges.range_start < ? THEN ${oldSample} END,
        CASE WHEN ranges.range_end > ? THEN ${currentSample} END
      )`;
      bindValues.push(tableBoundary, ...sampleBindValues, tableBoundary, ...sampleBindValues);
    }
  } else {
    bindValues.push(...sampleBindValues);
  }

  return {
    sql: `
      WITH RECURSIVE sample_ranges(range_start, range_end) AS (
        SELECT ?, ?
        UNION ALL
        SELECT
          range_end,
          MIN(range_end + ?, ?)
        FROM sample_ranges
        WHERE range_end < ?
      ),
      id_ranges AS (
        SELECT
          range_start,
          range_end,
          ? + CAST(
            substr(
              strftime(
                '%Y%m%d%H%M%S',
                CAST(range_start / 1000 AS INTEGER),
                'unixepoch'
              ),
              3
            ) AS INTEGER
          ) AS start_id,
          ? + CAST(
            substr(
              strftime(
                '%Y%m%d%H%M%S',
                CAST(range_end / 1000 AS INTEGER),
                'unixepoch'
              ),
              3
            ) AS INTEGER
          ) AS end_id
        FROM sample_ranges
      )
      SELECT ${sampleExpression} AS sample_json
      FROM id_ranges AS ranges
      ORDER BY ranges.range_start ASC
    `,
    bindValues
  };
}
