import type { Field, Scenario } from '../core/types'

export const controls: Field[] = [
  {key: 'nominal', label: '标称孔距', type: 'number', unit: 'mm', min: 1, max: 20, step: 0.001},
  {key: 'tolerance', label: '孔心相位容差', type: 'number', unit: 'mm', min: 0.005, max: 2, step: 0.005},
  {key: 'maxDeviation', label: '孔距偏离先验上限', type: 'number', unit: '%', min: 0.1, max: 10, step: 0.1},
]

export const scenarios: Scenario[] = [
  {name: '16 mm 常规片检', description: '7.620 毫米标称孔距，先用 0.160 毫米容差查明显缺位。', values: {nominal: 7.62, tolerance: 0.16, maxDeviation: 1}},
  {name: '接缝严差', description: '片段先验不变，相位容差收到 0.045 毫米。', values: {nominal: 7.62, tolerance: 0.045, maxDeviation: 1}},
  {name: '短孔距备查', description: '换 7.605 毫米短节距样片的先验，并缩紧孔距偏离比例。', values: {nominal: 7.605, tolerance: 0.08, maxDeviation: 0.2}},
]
