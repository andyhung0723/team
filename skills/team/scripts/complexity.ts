import { z } from 'zod';

const signal = z.enum([
  'trivial',
  'light',
  'cross-module',
  'architecture',
  'ambiguous',
  'irreversible',
  'sensitive',
  'design',
  'images',
  'browser',
]);
export function classify(signals: string[], forceComplex: boolean) {
  const flags = new Set(signal.array().parse(signals));
  const security = flags.has('sensitive') || flags.has('irreversible');
  const complex = forceComplex || security || flags.has('architecture') || flags.has('ambiguous');
  return {
    flags,
    security,
    complex,
    trivial: !complex && flags.size === 1 && flags.has('trivial'),
  };
}
