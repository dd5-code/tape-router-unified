import React, { useState, useEffect } from 'react';
import { Clock, ShieldAlert, Zap, Layers } from 'lucide-react';

export interface MarketSessionInfo {
  regime: 'REGULAR_HOURS' | 'OPEN_CLOSE_VOLATILITY' | 'EXTENDED_HOURS';
  name: string;
  timeStr: string;
  bufferBps: number;
  description: string;
  color: string;
  badgeBg: string;
  borderColor: string;
  dotColor: string;
}

export function computeLiveMarketSession(): MarketSessionInfo {
  const now = new Date();
  const nyTimeStr = now.toLocaleTimeString('en-US', {
    timeZone: 'America/New_York',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
  const nyDayStr = now.toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
  });
  const [hStr, mStr] = nyTimeStr.split(':');
  const minuteOfDay = parseInt(hStr, 10) * 60 + parseInt(mStr, 10);
  const isWeekend = nyDayStr === 'Sat' || nyDayStr === 'Sun';

  if (isWeekend) {
    return {
      regime: 'EXTENDED_HOURS',
      name: 'Weekend Session',
      timeStr: `${nyTimeStr} ET (${nyDayStr})`,
      bufferBps: 4.0,
      description: 'Boosted 2-Hop USDG/WETH Bridge Routing Active',
      color: 'text-indigo-300',
      badgeBg: 'bg-indigo-500/10',
      borderColor: 'border-indigo-500/30',
      dotColor: 'bg-indigo-400 shadow-[0_0_8px_#818CF8]',
    };
  }

  // 09:45 to 15:50 ET -> REGULAR_HOURS
  if (minuteOfDay >= 585 && minuteOfDay < 950) {
    return {
      regime: 'REGULAR_HOURS',
      name: 'NYSE Regular Hours',
      timeStr: `${nyTimeStr} ET`,
      bufferBps: 1.5,
      description: 'Standard Tight Tick-Drift Buffer & High-Turnover Weights',
      color: 'text-emerald-300',
      badgeBg: 'bg-emerald-500/10',
      borderColor: 'border-emerald-500/30',
      dotColor: 'bg-emerald-400 shadow-[0_0_8px_#10B981]',
    };
  }

  // 09:25 to 09:45 ET OR 15:50 to 16:05 ET -> OPEN_CLOSE_VOLATILITY
  if ((minuteOfDay >= 565 && minuteOfDay < 585) || (minuteOfDay >= 950 && minuteOfDay < 965)) {
    return {
      regime: 'OPEN_CLOSE_VOLATILITY',
      name: 'Open/Close Volatility',
      timeStr: `${nyTimeStr} ET`,
      bufferBps: 3.5,
      description: 'Stale-Tick Cross-Venue Arbitrage & Equity Gap Protection',
      color: 'text-amber-300',
      badgeBg: 'bg-amber-500/10',
      borderColor: 'border-amber-500/30',
      dotColor: 'bg-amber-400 shadow-[0_0_8px_#F59E0B]',
    };
  }

  // 16:05 to 09:25 ET -> EXTENDED_HOURS
  return {
    regime: 'EXTENDED_HOURS',
    name: 'Extended Hours',
    timeStr: `${nyTimeStr} ET`,
    bufferBps: 4.0,
    description: 'Boosted 2-Hop USDG/WETH Bridge Routing Active',
    color: 'text-indigo-300',
    badgeBg: 'bg-indigo-500/10',
    borderColor: 'border-indigo-500/30',
    dotColor: 'bg-indigo-400 shadow-[0_0_8px_#818CF8]',
  };
}

export function MarketRegimeBadge() {
  const [session, setSession] = useState<MarketSessionInfo>(computeLiveMarketSession);

  useEffect(() => {
    const timer = setInterval(() => {
      setSession(computeLiveMarketSession());
    }, 10000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div
      title={`Market Regime: ${session.name} | Buffer: ${session.bufferBps} bps | ${session.description}`}
      className={`hidden md:flex text-xs border px-3 py-1.5 rounded-lg font-mono items-center space-x-2 transition-all ${session.badgeBg} ${session.borderColor} ${session.color}`}
    >
      <span className={`w-2 h-2 rounded-full ${session.dotColor}`}></span>
      <div className="flex items-center space-x-1.5">
        <span className="font-semibold">{session.name}</span>
        <span className="text-[10px] opacity-80">({session.bufferBps} bps drift)</span>
        <span className="text-[10px] text-slate-400">[{session.timeStr}]</span>
      </div>
    </div>
  );
}
