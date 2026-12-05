import type { Finding, Item, Parameters, Result } from '../core/types'
import { fitHoles } from './fit'

const number = (value: string | number | undefined, fallback: number, min: number, max: number) => {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.max(min, Math.min(max, numeric)) : fallback
}
const mm = (distance: number) => distance.toFixed(3) + ' mm'

export function evaluate(items: Item[], parameters: Parameters): Result {
  const nominal = number(parameters.nominal, 7.62, 1, 20)
  const tolerance = number(parameters.tolerance, 0.16, 0.005, 2)
  const maxDeviation = number(parameters.maxDeviation, 1, 0.1, 10)
  const sorted = items.map(item => ({item, position: number(item.values.position, 0, 0, 10000)}))
    .sort((a, b) => a.position - b.position || a.item.id.localeCompare(b.item.id))
  const distinct = new Set(sorted.map(row => row.position)).size
  const defensible = distinct >= 2 && sorted.at(-1)!.position - sorted[0].position >= nominal / 2
  if (!defensible) {
    return {
      headline: items.length ? '至少需要两个不同的孔心坐标' : '请先登记片段的孔心坐标',
      summary: '为估计孔距，所测最远两孔还应相隔至少半个标称孔距。',
      metrics: [{label: '待录孔距', value: mm(nominal), detail: '按胶片边码核对标称孔距'}, {label: '有效坐标', value: String(distinct), detail: '按孔心标尺读数去重'}],
      findings: [], plot: {title: '孔心相位待计算', unit: 'mm', variant: 'range', marks: []},
    }
  }

  const {phase, pitch, rows} = fitHoles(sorted.map(row => row.position), nominal)
  const drift = ((pitch - nominal) / nominal) * 100
  let missing = 0
  let outliers = 0
  let duplicated = 0
  const findings: Finding[] = []
  for (const [index, row] of rows.entries()) {
    const previous = rows[index - 1]
    const gap = previous ? row.slot - previous.slot - 1 : 0
    const repeated = gap < 0
    const outlier = Math.abs(row.residual) > tolerance
    const unclear = sorted[index].item.values.quality === '需核照片'
    if (outlier) outliers += 1
    if (repeated) duplicated += 1
    if (gap > 0) missing += gap
    const tags = [outlier ? '孔心偏位' : '', repeated ? '重复槽号' : '', gap > 0 ? `前段疑缺 ${gap} 孔` : '', unclear ? '请核原照' : ''].filter(Boolean)
    findings.push({
      id: sorted[index].item.id, title: sorted[index].item.name, tone: tags.length ? 'warn' : 'good', value: tags.join(' · ') || '在相位带内',
      detail: `第 ${row.slot + 1} 槽 · 实测 ${mm(row.position)} · 拟合 ${mm(phase + row.slot * pitch)} · 残差 ${row.residual >= 0 ? '+' : ''}${mm(row.residual)}。`,
    })
  }
  return {
    headline: `疑缺 ${missing} 孔，${outliers} 处相位超差`,
    summary: `${Math.abs(drift) > maxDeviation ? '拟合孔距偏离标称值，请复核胶片种类和量尺校准。' : '已定位可见区间内疑点，请按孔槽次序复看原照。'}${duplicated ? `另有 ${duplicated} 个坐标落入同一槽号。` : ''}`,
    metrics: [
      {label: '拟合孔距', value: mm(pitch), detail: `较标称 ${drift >= 0 ? '+' : ''}${drift.toFixed(3)}%`},
      {label: '首槽相位', value: mm(phase), detail: '相对于同一标尺原点'},
      {label: '相位允许绝对差', value: mm(tolerance), detail: '每个孔心与拟合槽中心的差'},
    ],
    findings,
    plot: {title: '各孔相位绝对残差', unit: 'mm', variant: 'range', marks: rows.map((row, index) => ({label: `槽 ${row.slot + 1}`, value: Number(Math.abs(row.residual).toFixed(4)), limit: tolerance, group: sorted[index].item.name}))},
  }
}
