// 미국 물가전망 v2(성분형) — node --test. 합성 데이터만 사용(실데이터 갱신에 영향받지 않음).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextPeriod } from '../js/calc.js';
import { coreFadeMM, extendGasoline, energyPathMM, v2MMPath, buildV2, buildSeasonalEx } from '../js/us-inflation-v2.js';
import { buildForecastUS } from '../js/us-inflation-calc.js';

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} ≉ ${b} (±${tol})`);
function idx(start, n, mmAt) {
  const out = []; let p = start, v = 100;
  for (let i = 0; i < n; i++) { out.push({ period: p, value: v }); p = nextPeriod(p); v *= 1 + mmAt(p, i) / 100; }
  return out;
}
const N = 143; // 2015-01 .. 2026-11
const T23 = ((1.023) ** (1 / 12) - 1) * 100;
const core = idx('2015-01', N, () => 0.3);
const series = {
  'us-cpi-core': { data: core },
  'us-cpi-headline': { data: idx('2015-01', N, (_, i) => 0.3 + 0.05 * Math.sin(i)) },
};
const energy = {
  'us-cpi-food': { data: idx('2015-01', N, (_, i) => 0.2 + 0.1 * Math.cos(i * 1.7)) },
  'us-cpi-energy': { data: idx('2015-01', N, (_, i) => 2 * Math.sin(i * 0.9)) },
  'us-gasoline-monthly': { data: idx('2015-01', N + 1, (_, i) => 4 * Math.sin(i * 0.9)) },
};

test('근원: 반감기 6개월이면 6개월 뒤 목표와의 격차가 절반', () => {
  const g = coreFadeMM(core, 12, 2.3);
  assert.equal(g[0].period, '2026-12');
  near(g[5].value - T23, (0.3 - T23) / 2);
  near(g[11].value - T23, (0.3 - T23) / 4);
});

test('근원: 2021~22 급등은 계절 편차에 섞이지 않음', () => {
  const surge = idx('2015-01', N, (p) => (/^202[12]-0[1-6]/.test(p) ? 1.5 : 0.3));
  const a = coreFadeMM(surge, 12, 2.3), b = coreFadeMM(core, 12, 2.3);
  a.forEach((x, i) => near(x.value, b[i].value, 1e-6));
});

test('휘발유 경로: 분기값 적용, 전망 없는 달은 직전 값 유지, 실적은 불변', () => {
  const g = extendGasoline([{ period: '2026-12', value: 3.4 }], { '2027-Q1': 3.5 }, '2027-05');
  assert.deepEqual(g.map((x) => x.value), [3.4, 3.5, 3.5, 3.5, 3.5, 3.5]);
  assert.deepEqual(extendGasoline([{ period: '2026-12', value: 3.4 }], null, '2027-02').map((x) => x.value), [3.4, 3.4, 3.4]);
});

test('에너지: 휘발유 실적월은 나우캐스트(유지·경로 동일), 이후 유지안은 비휘발유 가정만', () => {
  const base = { energyData: energy['us-cpi-energy'].data, gasData: energy['us-gasoline-monthly'].data, n: 6 };
  const hold = energyPathMM({ ...base, hold: true });
  const path = energyPathMM({ ...base, quarters: { '2027-Q1': 200 } });
  near(hold[0].value, path[0].value);
  hold.slice(1).forEach((x) => near(x.value, 0.10));
  assert.ok(path[1].value > hold[1].value);
});

test('성분 실측이 헤드라인보다 한 달 앞서면 실측 m-m을 사용', () => {
  const late = { ...series, 'us-cpi-headline': { data: series['us-cpi-headline'].data.slice(0, -1) } };
  const jump = structuredClone(energy);
  const e = jump['us-cpi-energy'].data; e[e.length - 1].value *= 1.1;
  const args = { seriesId: 'us-cpi-headline', series: late, quarters: null, n: 3 };
  const a = v2MMPath({ ...args, energy }), b = v2MMPath({ ...args, energy: jump });
  assert.equal(a[0].period, '2026-11');
  assert.ok(Math.abs(b[0].value - a[0].value) > 1e-3);
});

test('에너지 입력 없으면 헤드라인은 null, 근원은 산출', () => {
  assert.equal(v2MMPath({ seriesId: 'us-cpi-headline', series, energy: undefined, n: 3 }), null);
  assert.equal(buildV2({ seriesId: 'us-cpi-headline', series }), null);
  assert.equal(v2MMPath({ seriesId: 'us-cpi-core', series, n: 3 }).length, 3);
});

test('buildV2: 전 달 입력하면 v1과 같은 y-y, 24개월 지평도 결측 없음', () => {
  const overrides = []; let p = '2026-11';
  for (let i = 0; i < 24; i++) { p = nextPeriod(p); overrides.push({ period: p, mm: 0.25 }); }
  const v2 = buildV2({ seriesId: 'us-cpi-headline', series, energy, overrides, forecastMonths: 24 });
  const v1 = buildForecastUS(series['us-cpi-headline'].data, { mm_overrides: overrides }, { window_years: 10 }, 24);
  assert.equal(v2.yoy_forecast.length, 24);
  v2.yoy_forecast.forEach((x, i) => near(x.value, v1.yoy_forecast[i].value));
  assert.deepEqual(v2.annual.map((y) => y.year), [2026, 2027]);
});

test('시즈널(21~22 제외): 급등기 표본만 빠지고 v1 경로는 그대로', () => {
  const surge = { 'us-cpi-headline': { data: idx('2015-01', N, (p) => (/^202[12]-/.test(p) ? 0.8 : 0.3)) } };
  const ex = buildSeasonalEx({ seriesId: 'us-cpi-headline', series: surge, forecastMonths: 24 });
  ex.mm_path.forEach((p) => near(p.value, 0.3, 1e-6));
  assert.equal(ex.yoy_forecast.length, 24);
  const v1 = buildForecastUS(surge['us-cpi-headline'].data, { mm_overrides: [] }, { window_years: 10 }, 12);
  assert.ok(v1.mm_forecast[1].value > 0.35);
});

test('시즈널(21~22 제외): 입력한 달은 입력값 우선, 5년 창에서도 결측 없음', () => {
  const ov = [{ period: '2026-12', mm: 1 }];
  const a = buildSeasonalEx({ seriesId: 'us-cpi-headline', series, windowYears: 5, overrides: ov });
  const b = buildSeasonalEx({ seriesId: 'us-cpi-headline', series, windowYears: 5 });
  assert.ok(a.yoy_forecast[0].value > b.yoy_forecast[0].value);
});
