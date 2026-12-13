import FFT from 'fft.js';

// JMA's frequency response, acceleration input in gal (cm/s²).
export function response(f) {
  if (f === 0) return 0;
  const y = f / 10;
  const high = 1 + .694*y**2 + .241*y**4 + .0557*y**6 + .009664*y**8 + .00134*y**10 + .000155*y**12;
  return Math.sqrt(-Math.expm1(-((f/.5)**3)) / (f * high));
}
export function roundIntensity(value) { return Math.trunc(Math.round((value + Number.EPSILON) * 100) / 10) / 10; }
export function intensityClass(value) {
  if (value === null || !Number.isFinite(value)) return null;
  return ['0','1','2','3','4','5弱','5強','6弱','6強','7'][[.5,1.5,2.5,3.5,4.5,5,5.5,6,6.5].filter(x => value >= x).length];
}
export function calculateIntensity(samples, sampleRate) {
  if (samples.length < Math.ceil(.3 * sampleRate)) throw new Error('insufficient samples');
  const n = 2 ** Math.ceil(Math.log2(samples.length));
  const fft = new FFT(n);
  const axes = [0,1,2].map(axis => {
    const mean = samples.reduce((s,p) => s+p[axis],0)/samples.length;
    const input = new Float64Array(n);
    samples.forEach((p,i) => { input[i] = p[axis]-mean; });
    const spectrum = fft.createComplexArray();
    fft.realTransform(spectrum, input); fft.completeSpectrum(spectrum);
    for (let k=0;k<n;k++) {
      const gain = response(Math.min(k,n-k)*sampleRate/n);
      spectrum[k*2] *= gain; spectrum[k*2+1] *= gain;
    }
    const filtered = fft.createComplexArray(); fft.inverseTransform(filtered,spectrum);
    return filtered;
  });
  const vector = samples.map((_,i)=>Math.hypot(...axes.map(a=>a[i*2]))).sort((a,b)=>b-a);
  const a = vector[Math.ceil(.3*sampleRate)-1];
  const raw = a > 1e-9 ? 2*Math.log10(a)+.94 : null;
  const intensity = raw === null ? null : roundIntensity(raw);
  return { intensity, class: intensityClass(intensity), aGal: a, windowSeconds: samples.length/sampleRate, method: 'jma-frequency-filter-rolling-60s', reference: true };
}
