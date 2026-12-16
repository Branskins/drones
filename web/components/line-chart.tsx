'use client';

import { useEffect, useRef, useState } from 'react';

export interface Series {
  label: string;
  color: string;
  values: number[];
}

export interface Marker {
  idx: number;
  value: number;
  kind: 'buy' | 'sell';
}

const BUY = '#199e70';
const SELL = '#c98500';
const HEIGHT = 240;
const PAD = { top: 12, right: 12, bottom: 24, left: 64 };

/** Round axis values covering min..max. */
function ticks(min: number, max: number): number[] {
  const raw = (max - min) / 4 || 1;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const size = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  const first = Math.ceil(min / size);
  return Array.from({ length: Math.floor(max / size) - first + 1 }, (_, i) => (first + i) * size);
}

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);

/** Line chart with a crosshair. The parent owns `hover`, so stacked charts stay in step. */
export default function LineChart({
  title,
  times,
  series,
  markers = [],
  zeroLine = false,
  format,
  hover,
  onHover,
}: {
  title: string;
  times: number[];
  series: Series[];
  markers?: Marker[];
  zeroLine?: boolean;
  format: (n: number) => string;
  hover: number | null;
  onHover: (idx: number | null) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);

  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  const last = times.length - 1;
  const all = [...series.flatMap((s) => s.values), ...markers.map((m) => m.value)];
  if (zeroLine) all.push(0);
  let min = all.reduce((a, b) => Math.min(a, b), Infinity);
  let max = all.reduce((a, b) => Math.max(a, b), -Infinity);
  const margin = (max - min) * 0.05 || 1;
  min -= margin;
  max += margin;

  const plotWidth = Math.max(1, width - PAD.left - PAD.right);
  const x = (i: number) => PAD.left + (last ? i / last : 0) * plotWidth;
  const y = (v: number) => PAD.top + ((max - v) / (max - min)) * (HEIGHT - PAD.top - PAD.bottom);
  const clamp = (i: number) => Math.min(last, Math.max(0, i));
  const at = hover === null ? null : clamp(hover);
  const dayMarkers = markers.filter((m) => m.idx === at);

  return (
    <figure>
      <figcaption className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1">
        <strong>{title}</strong>
        {series.length > 1 &&
          series.map((s) => (
            <span key={s.label} className="flex items-center gap-1.5 text-sm text-neutral-300">
              <span className="inline-block h-0.5 w-4" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
        {markers.length > 0 && (
          <span className="text-sm text-neutral-300">
            <span style={{ color: BUY }}>▲</span> buy <span style={{ color: SELL }}>▼</span> sell
          </span>
        )}
      </figcaption>
      <div ref={box} className="relative">
        <svg
          width="100%"
          height={HEIGHT}
          role="img"
          aria-label={title}
          tabIndex={0}
          className="block touch-pan-y"
          onPointerMove={(e) => {
            const left = e.currentTarget.getBoundingClientRect().left;
            onHover(clamp(Math.round(((e.clientX - left - PAD.left) / plotWidth) * last)));
          }}
          onPointerLeave={() => onHover(null)}
          onBlur={() => onHover(null)}
          onKeyDown={(e) => {
            const move = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
            if (!move) return;
            e.preventDefault();
            onHover(clamp((at ?? last) + move));
          }}
        >
          {ticks(min, max).map((v) => (
            <g key={v}>
              <line
                x1={PAD.left}
                x2={width - PAD.right}
                y1={y(v)}
                y2={y(v)}
                stroke={zeroLine && v === 0 ? '#737373' : '#262626'}
              />
              <text x={PAD.left - 8} y={y(v) + 4} textAnchor="end" fontSize={12} fill="#a3a3a3">
                {format(v)}
              </text>
            </g>
          ))}
          <text x={PAD.left} y={HEIGHT - 6} fontSize={12} fill="#a3a3a3">
            {day(times[0])}
          </text>
          <text x={width - PAD.right} y={HEIGHT - 6} textAnchor="end" fontSize={12} fill="#a3a3a3">
            {day(times[last])}
          </text>
          {series.map((s) => (
            <path
              key={s.label}
              d={s.values
                .map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`)
                .join('')}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
            />
          ))}
          {markers.map((m, i) => {
            const up = m.kind === 'buy' ? 1 : -1;
            return (
              <path
                key={i}
                d={`M${x(m.idx)},${y(m.value) - 5 * up}l5,${9 * up}h-10z`}
                fill={m.kind === 'buy' ? BUY : SELL}
                stroke="#0a0a0a"
              />
            );
          })}
          {at !== null && (
            <>
              <line x1={x(at)} x2={x(at)} y1={PAD.top} y2={HEIGHT - PAD.bottom} stroke="#737373" />
              {series.map((s) => (
                <circle
                  key={s.label}
                  cx={x(at)}
                  cy={y(s.values[at])}
                  r={4}
                  fill={s.color}
                  stroke="#0a0a0a"
                  strokeWidth={2}
                />
              ))}
            </>
          )}
        </svg>
        {at !== null && (
          <div
            className="pointer-events-none absolute top-2 z-10 whitespace-nowrap rounded-md border border-neutral-700 bg-neutral-900 px-3 py-2 text-sm"
            style={x(at) > width / 2 ? { right: width - x(at) + 10 } : { left: x(at) + 10 }}
          >
            <div className="text-neutral-400">{day(times[at])}</div>
            {series.map((s) => (
              <div key={s.label} className="flex items-center gap-2">
                <span className="inline-block h-0.5 w-3" style={{ background: s.color }} />
                {s.label}: {format(s.values[at])}
              </div>
            ))}
            {dayMarkers.slice(0, 5).map((m, i) => (
              <div key={i}>
                {m.kind === 'buy' ? 'Bought' : 'Sold'} at {format(m.value)}
              </div>
            ))}
            {dayMarkers.length > 5 && <div>and {dayMarkers.length - 5} more</div>}
          </div>
        )}
      </div>
    </figure>
  );
}
