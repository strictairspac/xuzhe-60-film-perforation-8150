export type Positioned = {position: number; slot: number}

function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b)
  const center = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[center] : (sorted[center - 1] + sorted[center]) / 2
}

function fit(rows: Positioned[], nominal: number) {
  // Limit the slope sample count, preserving observations at both time ends.
  const size = Math.min(80, rows.length)
  const sample = Array.from({length: size}, (_, index) => rows[Math.round(index * (rows.length - 1) / (size - 1))])
  const slopes: number[] = []
  for (const [index, a] of sample.entries()) {
    for (const b of sample.slice(index + 1)) if (b.slot > a.slot) slopes.push((b.position - a.position) / (b.slot - a.slot))
  }
  const pitch = slopes.length ? median(slopes) : nominal
  return {pitch, phase: median(rows.map(row => row.position - pitch * row.slot))}
}

export function fitHoles(points: number[], nominal: number) {
  let slot = 0
  const provisional = points.map((position, index) => {
    if (index) slot += Math.max(0, Math.round((position - points[index - 1]) / nominal))
    return {position, slot}
  })
  const first = fit(provisional, nominal)
  const assigned = points.map(position => ({position, slot: Math.round((position - first.phase) / first.pitch)}))
  const minimum = assigned[0].slot
  const shifted = assigned.map(row => ({...row, slot: row.slot - minimum}))
  const {phase, pitch} = fit(shifted, nominal)
  return {phase, pitch, rows: shifted.map(row => ({...row, residual: row.position - phase - pitch * row.slot}))}
}
