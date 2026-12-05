import type { Field, Item } from '../core/types'

export const fields: Field[] = [
  {key: 'position', label: '沿标尺的孔心坐标', type: 'number', unit: 'mm', min: 0, max: 10000, step: 0.001},
  {key: 'quality', label: '影像识别质量', type: 'select', options: ['清晰', '需核照片']},
]

export const seedRecords: Item[] = [
  {id: 'H01', name: '起点孔心 01', group: '首段原片', values: {position: 2.69, quality: '清晰'}, note: '孔心对应标尺 2.69 毫米。'},
  {id: 'H02', name: '首段孔心 02', group: '首段原片', values: {position: 10.27, quality: '清晰'}, note: '量具沿同一侧齿孔靠边。'},
  {id: 'H03', name: '首段孔心 03', group: '首段原片', values: {position: 17.92, quality: '清晰'}, note: '片框边缘抖动轻微。'},
  {id: 'H04', name: '接缝前孔心 04', group: '首段原片', values: {position: 25.54, quality: '清晰'}, note: '此孔之后接缝边有一段孔道不可见。'},
  {id: 'H05', name: '接缝后孔心 05', group: '补片接缝', values: {position: 40.87, quality: '清晰'}, note: '接缝后第一处可辨孔心。'},
  {id: 'H06', name: '补片孔心 06', group: '补片接缝', values: {position: 48.36, quality: '清晰'}, note: '片缘有轻微翘起，需比较残差。'},
  {id: 'H07', name: '尾段孔心 07', group: '尾部回收片', values: {position: 63.62, quality: '清晰'}, note: '前一个孔似乎被旧胶带遮住。'},
  {id: 'H08', name: '尾段孔心 08', group: '尾部回收片', values: {position: 71.23, quality: '需核照片'}, note: '标出轮廓中心供复核，反光略强。'},
]
