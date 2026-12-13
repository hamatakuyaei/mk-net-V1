import { createHash, timingSafeEqual } from 'node:crypto';
export const hash=value=>createHash('sha256').update(value).digest('hex');
export const equalSecret=(a,b)=>typeof a==='string'&&typeof b==='string'&&timingSafeEqual(Buffer.from(hash(a)),Buffer.from(hash(b)));
