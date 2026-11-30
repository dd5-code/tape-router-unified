import React from 'react';
import { TAPE_EMBLEM_DATA_URL } from '../assets/logo';

interface TapeLogoProps {
  className?: string;
  showWordmark?: boolean;
}

export function TapeLogo({ className = '', showWordmark = true }: TapeLogoProps) {
  return (
    <div className={`flex items-center space-x-3.5 ${className}`}>
      {/* 3D Infinity Ribbon Emblem (Zero box, pure floating mark) */}
      <img
        src={TAPE_EMBLEM_DATA_URL}
        alt="Tape Finance"
        className="h-11 w-auto object-contain drop-shadow-[0_0_15px_rgba(0,229,255,0.5)] select-none pointer-events-none"
      />

      {showWordmark && (
        <div className="flex flex-col justify-center">
          <div className="flex items-center space-x-2 leading-none">
            <span className="font-black text-white text-2xl tracking-[0.08em] font-sans">
              TAPE
            </span>
            <span className="font-medium text-[#00E5FF] text-2xl tracking-[0.08em] font-sans">
              FINANCE
            </span>
          </div>
          <p className="text-[11px] text-slate-400 font-medium tracking-tight mt-1">
            Institutional Convex Routing & Multi-Venue Split
          </p>
        </div>
      )}
    </div>
  );
}

export default TapeLogo;
