import { L } from './lang.mjs'
const refuse = () => { throw new Error(L('Bu kaynak türü bu sürümde yok; ONO ile görüşün', 'This source type is not in this edition; please contact ONO')) }
export const rowFromXml = refuse
export const soapRequest = async () => refuse()
