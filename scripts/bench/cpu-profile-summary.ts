// Summarises a V8 .cpuprofile by self time: per package/file group and the top functions.
// Usage: tsx scripts/bench/cpu-profile-summary.ts <file.cpuprofile> <label>
import { readFileSync } from 'node:fs';

interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string; url: string } }[];
  samples: number[];
  timeDeltas: number[];
}
const [file, label = 'profile'] = process.argv.slice(2);
if (!file) throw new Error('usage: cpu-profile-summary.ts <file.cpuprofile> <label>');
const profile = JSON.parse(readFileSync(file, 'utf8')) as CpuProfile;
const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
const selfTime = new Map<number, number>();
profile.samples.forEach((id, i) =>
  selfTime.set(id, (selfTime.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)),
);

const group = (url: string): string => {
  if (!url) return '(idle, program, gc)';
  if (url.includes('node_modules/')) {
    const parts = (url.split('node_modules/').pop() ?? '').split('/');
    const scope = parts[0] ?? '';
    return `node_modules/${scope.startsWith('@') ? `${scope}/${parts[1] ?? ''}` : scope}`;
  }
  if (url.includes('/dist/')) return `app: ${url.split('/dist/').pop() ?? ''}`;
  return `node: ${
    url
      .replace(/^node:/, '')
      .split('/')
      .pop() ?? ''
  }`;
};

let total = 0;
const groups = new Map<string, number>();
const functions = new Map<string, number>();
for (const [id, t] of selfTime) {
  total += t;
  const cf = nodes.get(id)?.callFrame ?? { functionName: '', url: '' };
  const g = group(cf.url);
  groups.set(g, (groups.get(g) ?? 0) + t);
  const fn = `${cf.functionName || '(anonymous)'} ${g}`;
  functions.set(fn, (functions.get(fn) ?? 0) + t);
}
const top = (m: Map<string, number>, n: number) =>
  [...m]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, t]) => ({ name, self_pct: Math.round((t / total) * 1000) / 10 }));

console.log(
  JSON.stringify({
    type: 'cpu_profile',
    label,
    profiled_seconds: Math.round(total / 1e5) / 10,
    groups: top(groups, 15),
    functions: top(functions, 20),
  }),
);
