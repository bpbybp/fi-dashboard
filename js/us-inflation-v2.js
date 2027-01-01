// us-inflation-v2.js — 미국 물가전망 v2(성분형) m-m 경로. 순수 함수, 브라우저+Node 공용.
// v1(10년 같은 달 평균, us-inflation-calc.js)은 그대로 두고 나란히 비교하기 위한 두 번째 산식.
//
// 근원: 최근 12개월 평균 m-m → 목표 m-m 로 반감기 6개월 지수 감쇠 + 같은 달 계절 편차.
// 헤드라인: w_c·근원 + w_f·식품(같은 달 평균) + w_e·에너지 (가중치는 최근 60개월 제약 최소제곱).
//   PCE 헤드라인은 근원 PCE + CPI 식품·에너지로 합성한다(PCE 성분 지수는 미적재).
// 에너지: 휘발유 실적이 있는 달은 나우캐스트 회귀(a + b·디시즌 휘발유 m-m),
//   그 뒤는 b·(휘발유 경로 m-m − 계절 편차) + NON_GAS_MM.
// 2021~22년은 계절 편차·식품 평균 표본에서만 뺀다(최근 12개월 추세·회귀에는 손대지 않음).

import { nextPeriod, comparePeriods, periodMonth, seasonalAvgMM } from './calc.js';
import { computeMMGapAware, buildForecastUS, annualYoYSummaryUS } from './us-inflation-calc.js';
import { energyNowcast, estimateWeights, seasonalMonthMap } from './us-energy-nowcast.js';

export const V2_PARAMS = {
  halfLife: 6,          // 개월. 2015~2026 백테스트에서 6·12·24 중 선택(표본 내 선택).
  windowYears: 10,
  trendMonths: 12,
  weightWindow: 60,
  nonGasMM: 0.10,       // 전기·가스 등 비휘발유 에너지의 지수 기여 가정(%/월)
  target: { cpi: 2.3, pce: 2.0 }, // 연율 %. CPI는 PCE 목표 2% + 통상 격차 0.3%p
};

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const isSurge = (period) => /^202[12]-/.test(period);
const noSurge = (mm) => mm.filter((p) => !isSurge(p.period));
const lastPeriod = (data) => data.reduce((m, p) => (comparePeriods(p.period, m) > 0 ? p.period : m), data[0].period);
const upto = (arr, end) => arr.filter((p) => comparePeriods(p.period, end) <= 0);

function monthsAfter(end, n) {
  const out = [];
  let p = nextPeriod(end);
  for (let i = 0; i < n; i++) { out.push(p); p = nextPeriod(p); }
  return out;
}

/** 근원 m-m 경로: 추세 감쇠 + 계절 편차. */
export function coreFadeMM(coreData, n, targetAnnual, params = V2_PARAMS) {
  const mm = computeMMGapAware(coreData);
  const end = lastPeriod(coreData);
  const target = ((1 + targetAnnual / 100) ** (1 / 12) - 1) * 100;
  const recent = mean(mm.slice(-params.trendMonths).map((p) => p.value));
  const year = seasonalAvgMM(noSurge(mm), params.windowYears, end, 12);
  const mu = mean(year.map((p) => p.value));
  const dev = new Map(year.map((p) => [periodMonth(p.period), p.value - mu]));
  return monthsAfter(end, n).map((period, i) => ({
    period,
    value: target + (recent - target) * 0.5 ** ((i + 1) / params.halfLife) + dev.get(periodMonth(period)),
  }));
}

/**
 * 휘발유 월 경로: 실적 + 분기 전망(분기 안에서는 평평). 전망이 없는 달은 직전 값 유지.
 * quarters=null 이면 전 구간 직전 값 유지(= '휘발유 현재 수준 유지').
 */
export function extendGasoline(gasData, quarters, end) {
  const out = gasData.map((p) => ({ period: p.period, value: p.value }));
  let { period, value } = out[out.length - 1];
  while (comparePeriods(period, end) < 0) {
    period = nextPeriod(period);
    const q = quarters?.[`${period.slice(0, 4)}-Q${Math.ceil(periodMonth(period) / 3)}`];
    if (Number.isFinite(q)) value = q;
    out.push({ period, value });
  }
  return out;
}

/** 에너지 CPI m-m 경로. hold=true 면 휘발유 현재 수준 유지(경로 구간은 NON_GAS_MM 만). */
export function energyPathMM({ energyData, gasData, quarters, n, hold = false, params = V2_PARAMS }) {
  const end = lastPeriod(energyData);
  const periods = monthsAfter(end, n);
  const gasLast = lastPeriod(gasData);
  const gasMM = computeMMGapAware(extendGasoline(gasData, hold ? null : quarters, periods[n - 1]));
  const gasMap = new Map(gasMM.map((p) => [p.period, p.value]));
  const energyMM = computeMMGapAware(energyData);
  const seas = seasonalMonthMap(upto(gasMM, end), params.windowYears, end);
  const seasMu = mean([...seas.values()]);
  return periods.map((period) => {
    const nc = energyNowcast({ gasMM, energyMM, endPeriod: end, targetPeriod: period });
    if (comparePeriods(period, gasLast) <= 0) return { period, value: nc.value };
    if (hold) return { period, value: params.nonGasMM };
    return { period, value: nc.b * (gasMap.get(period) - (seas.get(periodMonth(period)) - seasMu)) + params.nonGasMM };
  });
}

/**
 * v2 m-m 경로. 필요한 입력이 없으면 null(헤드라인인데 에너지 입력 부재 등).
 * @param series  us-inflation.json 의 series, @param energy us-energy-nowcast.json 의 series(근원은 없어도 됨)
 */
export function v2MMPath({ seriesId, series, energy, quarters, n, hold = false, params = V2_PARAMS }) {
  const family = seriesId.startsWith('us-pce') ? 'pce' : 'cpi';
  const target = params.target[family];
  const core = series[`us-${family}-core`]?.data;
  if (!core?.length) return null;
  if (seriesId.endsWith('-core')) return coreFadeMM(core, n, target, params);

  const own = series[seriesId]?.data;
  const food = energy?.['us-cpi-food']?.data;
  const en = energy?.['us-cpi-energy']?.data;
  const gas = energy?.['us-gasoline-monthly']?.data;
  if (!own?.length || !food?.length || !en?.length || !gas?.length) return null;

  const end = lastPeriod(own);
  const tail = (d) => upto(computeMMGapAware(d), end).slice(-params.weightWindow);
  const w = estimateWeights(tail(own), tail(core), tail(food), tail(en));
  // 성분별 실측이 있으면 실측 m-m 우선(예: CPI는 12월까지, PCE는 11월까지 나온 2주 동안).
  const merged = (data, forecast) => new Map([...forecast, ...computeMMGapAware(data)].map((p) => [p.period, p.value]));
  const m = n + 2; // 성분 마지막 실측월이 헤드라인보다 1~2개월 이른 경우까지 덮음
  const C = merged(core, coreFadeMM(core, m, target, params));
  const F = merged(food, seasonalAvgMM(noSurge(computeMMGapAware(food)), params.windowYears, lastPeriod(food), m));
  const E = merged(en, energyPathMM({ energyData: en, gasData: gas, quarters, n: m, hold, params }));
  const out = monthsAfter(end, n).map((period) => ({
    period, value: w.w_c * C.get(period) + w.w_f * F.get(period) + w.w_e * E.get(period),
  }));
  return out.every((p) => Number.isFinite(p.value)) ? out : null;
}

// 익년 12월까지의 개월 수와 화면 전망 기간 중 긴 쪽.
function horizon(data, forecastMonths) {
  const end = lastPeriod(data);
  const target = `${Number(end.slice(0, 4)) + 1}-12`;
  let n = 0;
  for (let p = end; comparePeriods(p, target) < 0; p = nextPeriod(p)) n++;
  return Math.max(n, forecastMonths);
}

/**
 * 시즈널(2021~22년 제외): v1과 같은 '같은 달 평균'인데 2021-01~2022-12 m-m을 표본에서 뺀다.
 * 창 길이는 늘리지 않는다. windowYears 는 화면의 시즈널 윈도우 선택을 그대로 따른다.
 */
export function buildSeasonalEx({ seriesId, series, windowYears = 10, overrides = [], forecastMonths = 12 }) {
  const data = series[seriesId].data;
  const path = seasonalAvgMM(noSurge(computeMMGapAware(data)), windowYears, lastPeriod(data), horizon(data, forecastMonths));
  return path.every((p) => Number.isFinite(p.value)) ? runPath({ seriesId, data, path, overrides, forecastMonths }) : null;
}

/** v2 경로를 v1 계산기에 태워 y-y 경로와 연평균을 산출. 사용자 입력(overrides)은 v1과 똑같이 우선한다. */
export function buildV2({ seriesId, series, energy, quarters, overrides = [], forecastMonths = 12, hold = false }) {
  const data = series[seriesId].data;
  const n = horizon(data, forecastMonths);
  const path = v2MMPath({ seriesId, series, energy, quarters, n, hold });
  return path && runPath({ seriesId, data, path, overrides, forecastMonths });
}

// m-m 경로(+사용자 입력)를 v1 계산기에 태운다.
function runPath({ seriesId, data, path, overrides, forecastMonths }) {
  const mm = new Map(path.map((p) => [p.period, p.value]));
  for (const o of overrides) if (mm.has(o.period)) mm.set(o.period, o.mm);
  const scenario = { series_id: seriesId, scenario_id: 'v2', mm_overrides: [...mm].map(([period, v]) => ({ period, mm: v })) };
  const meta = { series_id: seriesId, window_years: V2_PARAMS.windowYears };
  return {
    mm_path: path,
    yoy_forecast: buildForecastUS(data, scenario, meta, forecastMonths).yoy_forecast,
    annual: annualYoYSummaryUS(data, scenario, meta).years,
  };
}
