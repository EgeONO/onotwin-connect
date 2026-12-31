import { L } from './lang.mjs'
const refuse = () => { throw new Error(L('Bu kaynak türü bu sürümde yok; ONO ile görüşün', 'This source type is not in this edition; please contact ONO')) }
export const createEnergyClient = refuse
export const nextBuckets = refuse
export const tagState = refuse
export const readAnchored = refuse
