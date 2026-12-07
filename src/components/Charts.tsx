import React from "react";
import type { DecayCurvePoint, HedgeStressMatrix, PerpHedgePlan } from "../lib/quant";

export const LiquidityDecayChart: React.FC<{
  data: DecayCurvePoint[];
  elapsedPct: number;
}> = ({ data, elapsedPct }) => {
  if (data.length < 2) return null;
  const W = 520;
  const H = 180;
  const padL = 42;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const maxVal = Math.max(...data.map((d) => Math.max(d.pmAmmPoolValue, d.cpmmPoolValueRef)), 1);
  const toX = (pct: number) => padL + (pct / 100) * innerW;
  const toY = (v: number) => padT + innerH - (v / maxVal) * innerH;

  const pmPath = data
    .map((d, i) => `${i === 0 ? "M" : "L"} ${toX(d.pctElapsed).toFixed(1)} ${toY(d.pmAmmPoolValue).toFixed(1)}`)
    .join(" ");
  const pmArea = `${pmPath} L ${toX(100).toFixed(1)} ${(padT + innerH).toFixed(1)} L ${toX(0).toFixed(1)} ${(padT + innerH).toFixed(1)} Z`;

  const cpmmPath = data
    .map((d, i) => `${i === 0 ? "M" : "L"} ${toX(d.pctElapsed).toFixed(1)} ${toY(d.cpmmPoolValueRef).toFixed(1)}`)
    .join(" ");

  const clampedElapsed = Math.min(99, Math.max(1, elapsedPct));
  const curIdx = Math.min(data.length - 1, Math.max(0, Math.round((clampedElapsed / 100) * (data.length - 1))));
  const curPt = data[curIdx];

  return (
    <div className="w-full overflow-hidden">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto block" role="img" aria-label="Paradigm pm-AMM dynamic liquidity decay curve">
        <defs>
          <linearGradient id="pmFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#10b981" stopOpacity="0.32" />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* Horizontal gridlines */}
        {[0, 0.5, 1].map((f) => {
          const y = padT + innerH * (1 - f);
          const lbl = (maxVal * f) / 1_000_000;
          return (
            <g key={f}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="#1e293b" strokeDasharray="3 3" />
              <text x={padL - 6} y={y + 3} textAnchor="end" fill="#64748b" fontSize="9.5" fontFamily="monospace">
                ${lbl >= 1000 ? `${(lbl / 1000).toFixed(1)}k` : lbl.toFixed(0)}
              </text>
            </g>
          );
        })}

        {/* Area & Curves */}
        <path d={pmArea} fill="url(#pmFill)" />
        <path d={cpmmPath} fill="none" stroke="#f59e0b" strokeWidth="1.6" strokeDasharray="5 4" opacity="0.75" />
        <path d={pmPath} fill="none" stroke="#10b981" strokeWidth="2.4" />

        {/* Current elapsed marker */}
        <line
          x1={toX(clampedElapsed)}
          y1={padT}
          x2={toX(clampedElapsed)}
          y2={padT + innerH}
          stroke="#38bdf8"
          strokeWidth="1.2"
          strokeDasharray="3 3"
        />
        <circle
          cx={toX(curPt.pctElapsed)}
          cy={toY(curPt.pmAmmPoolValue)}
          r="4.5"
          fill="#10b981"
          stroke="#070b14"
          strokeWidth="2"
        />

        {/* X Axis labels */}
        {[0, 25, 50, 75, 100].map((pct) => (
          <text
            key={pct}
            x={toX(pct)}
            y={H - 7}
            textAnchor="middle"
            fill="#64748b"
            fontSize="9.5"
            fontFamily="monospace"
          >
            {pct === 0 ? "t=0" : pct === 100 ? "Expiry T" : `${pct}%`}
          </text>
        ))}
      </svg>
      <div className="mt-1.5 flex flex-wrap items-center gap-4 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3 h-0.5 bg-emerald-400 inline-block" />
          pm-AMM Dynamic V(P, t) = L₀√(T−t)·φ(Φ⁻¹(P))
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3 h-0.5 bg-amber-400/80 inline-block border-t border-dashed border-amber-400" />
          Static CPMM Cliff Risk
        </span>
        <span className="inline-flex items-center gap-1.5 text-sky-400">
          <span className="w-2 h-2 rounded-full bg-sky-400 inline-block" />
          Now ({clampedElapsed.toFixed(0)}% elapsed)
        </span>
      </div>
    </div>
  );
};

export const PerpHedgeShockChart: React.FC<{ plan: PerpHedgePlan; asset: string }> = ({ plan, asset }) => {
  const pts = plan.shockCurve;
  if (pts.length < 2) return null;

  const W = 520;
  const H = 190;
  const padL = 46;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const allVals = pts.flatMap((p) => [p.unhedgedPnlUsd, p.hedgedPnlUsd, p.perpPnlUsd, 0]);
  const maxAbs = Math.max(...allVals.map((v) => Math.abs(v)), 1);
  const toX = (shock: number) => padL + ((shock + 20) / 40) * innerW;
  const toY = (val: number) => padT + innerH / 2 - (val / (maxAbs * 1.15)) * (innerH / 2);

  const line = (getter: (p: (typeof pts)[number]) => number) =>
    pts.map((p, i) => `${i === 0 ? "M" : "L"} ${toX(p.shockPct).toFixed(1)} ${toY(getter(p)).toFixed(1)}`).join(" ");

  const zeroY = toY(0);

  return (
    <div className="w-full overflow-hidden">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto block" role="img" aria-label="Perp delta hedge shock PnL curve">
        {/* Zero baseline */}
        <line x1={padL} y1={zeroY} x2={W - padR} y2={zeroY} stroke="#334155" strokeWidth="1.2" />
        <line x1={toX(0)} y1={padT} x2={toX(0)} y2={padT + innerH} stroke="#1e293b" strokeDasharray="3 3" />

        {/* Y labels */}
        {[maxAbs, 0, -maxAbs].map((val, idx) => (
          <text
            key={idx}
            x={padL - 6}
            y={toY(val) + 3}
            textAnchor="end"
            fill="#64748b"
            fontSize="9.5"
            fontFamily="monospace"
          >
            {val >= 0 ? `+$${val.toFixed(0)}` : `-$${Math.abs(val).toFixed(0)}`}
          </text>
        ))}

        {/* Curves */}
        <path d={line((p) => p.perpPnlUsd)} fill="none" stroke="#38bdf8" strokeWidth="1.4" strokeDasharray="3 3" opacity="0.7" />
        <path d={line((p) => p.unhedgedPnlUsd)} fill="none" stroke="#fb7185" strokeWidth="1.8" strokeDasharray="5 3" />
        <path d={line((p) => p.hedgedPnlUsd)} fill="none" stroke="#10b981" strokeWidth="2.6" />

        {/* Zero shock dot */}
        <circle cx={toX(0)} cy={zeroY} r="3.5" fill="#10b981" stroke="#070b14" strokeWidth="1.5" />

        {/* X Axis labels */}
        {[-20, -10, 0, 10, 20].map((s) => (
          <text
            key={s}
            x={toX(s)}
            y={H - 7}
            textAnchor="middle"
            fill="#64748b"
            fontSize="9.5"
            fontFamily="monospace"
          >
            {s === 0 ? `${asset} Spot` : `${s > 0 ? "+" : ""}${s}%`}
          </text>
        ))}
      </svg>
      <div className="mt-1.5 flex flex-wrap items-center gap-4 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1.5 text-emerald-300">
          <span className="w-3 h-0.5 bg-emerald-400 inline-block" />
          Delta-Hedged Net P&L
        </span>
        <span className="inline-flex items-center gap-1.5 text-rose-300">
          <span className="w-3 h-0.5 bg-rose-400 inline-block" />
          Unhedged Binary P&L
        </span>
        <span className="inline-flex items-center gap-1.5 text-sky-300">
          <span className="w-3 h-0.5 bg-sky-400 inline-block" />
          Solana Perp Hedge Leg
        </span>
      </div>
    </div>
  );
};

export const HedgeStressTestChart: React.FC<{
  matrix: HedgeStressMatrix;
  asset: string;
}> = ({ matrix, asset }) => {
  const pts = matrix.scenarios;
  if (pts.length < 2) return null;

  const W = 560;
  const H = 205;
  const padL = 50;
  const padR = 16;
  const padT = 18;
  const padB = 28;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const allVals = pts.flatMap((p) => [p.unhedgedPnlUsd, p.netHedgedWithCarryUsd, p.perpPnlUsd, 0]);
  const maxAbs = Math.max(...allVals.map((v) => Math.abs(v)), 1);
  const minShock = pts[0].shockPct;
  const maxShock = pts[pts.length - 1].shockPct;
  const span = Math.max(maxShock - minShock, 1);

  const toX = (shock: number) => padL + ((shock - minShock) / span) * innerW;
  const toY = (val: number) => padT + innerH / 2 - (val / (maxAbs * 1.15)) * (innerH / 2);

  const line = (getter: (p: (typeof pts)[number]) => number) =>
    pts.map((p, i) => `${i === 0 ? "M" : "L"} ${toX(p.shockPct).toFixed(1)} ${toY(getter(p)).toFixed(1)}`).join(" ");

  const zeroY = toY(0);

  return (
    <div className="w-full overflow-hidden">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto block"
        role="img"
        aria-label="Interactive Hedge Stress-Test P&L Curve across +/-30% spot shocks"
      >
        {/* Zero baseline & +/-15% local band */}
        <rect
          x={toX(-15)}
          y={padT}
          width={Math.max(1, toX(15) - toX(-15))}
          height={innerH}
          fill="#10b981"
          opacity="0.045"
        />
        <line x1={padL} y1={zeroY} x2={W - padR} y2={zeroY} stroke="#334155" strokeWidth="1.2" />
        <line x1={toX(0)} y1={padT} x2={toX(0)} y2={padT + innerH} stroke="#1e293b" strokeDasharray="3 3" />

        {/* Y labels */}
        {[maxAbs, 0, -maxAbs].map((val, idx) => (
          <text
            key={idx}
            x={padL - 6}
            y={toY(val) + 3}
            textAnchor="end"
            fill="#64748b"
            fontSize="9.5"
            fontFamily="monospace"
          >
            {val >= 0 ? `+$${val.toFixed(0)}` : `-$${Math.abs(val).toFixed(0)}`}
          </text>
        ))}

        {/* Curves */}
        <path
          d={line((p) => p.perpPnlUsd)}
          fill="none"
          stroke="#38bdf8"
          strokeWidth="1.3"
          strokeDasharray="3 3"
          opacity="0.65"
        />
        <path
          d={line((p) => p.unhedgedPnlUsd)}
          fill="none"
          stroke="#fb7185"
          strokeWidth="2"
          strokeDasharray="5 3"
        />
        <path d={line((p) => p.netHedgedWithCarryUsd)} fill="none" stroke="#10b981" strokeWidth="2.8" />

        {/* Scenario markers */}
        {pts.map((p) => (
          <g key={p.shockPct}>
            <circle cx={toX(p.shockPct)} cy={toY(p.unhedgedPnlUsd)} r="3" fill="#fb7185" />
            <circle
              cx={toX(p.shockPct)}
              cy={toY(p.netHedgedWithCarryUsd)}
              r="3.8"
              fill="#10b981"
              stroke="#070b14"
              strokeWidth="1.5"
            />
          </g>
        ))}

        {/* X Axis labels */}
        {pts.map((p) => (
          <text
            key={p.shockPct}
            x={toX(p.shockPct)}
            y={H - 7}
            textAnchor="middle"
            fill="#94a3b8"
            fontSize="9.5"
            fontFamily="monospace"
          >
            {p.shockPct === 0 ? `${asset} 0%` : `${p.shockPct > 0 ? "+" : ""}${p.shockPct}%`}
          </text>
        ))}
      </svg>
      <div className="mt-1.5 flex flex-wrap items-center gap-4 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1.5 text-emerald-300">
          <span className="w-3 h-0.5 bg-emerald-400 inline-block" />
          DeltaPulse Hedged P&amp;L (incl. Funding Carry)
        </span>
        <span className="inline-flex items-center gap-1.5 text-rose-300">
          <span className="w-3 h-0.5 bg-rose-400 inline-block" />
          Bare Binary Outcome P&amp;L
        </span>
        <span className="inline-flex items-center gap-1.5 text-sky-300">
          <span className="w-3 h-0.5 bg-sky-400 inline-block" />
          Perp Hedge Leg
        </span>
      </div>
    </div>
  );
};
