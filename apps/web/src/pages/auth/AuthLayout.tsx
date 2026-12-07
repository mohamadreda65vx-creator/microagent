import { motion, useReducedMotion } from 'motion/react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Logo } from '../../components/brand/Logo';
import { MicroBus } from '../../components/brand/MicroBus';
import { SceneThemeToggle, useSceneTheme } from '../../components/brand/SceneThemeToggle';

export function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle?: string; children: ReactNode; footer?: ReactNode }) {
  const reduce = useReducedMotion();
  const [theme, toggleTheme] = useSceneTheme();
  return (
    <div className="relative min-h-dvh overflow-hidden bg-burgundy-50">
      <MicroBus mode={reduce ? 'static' : 'auto'} theme={theme} offset={4.5} className="absolute inset-0 size-full" />
      <div className="relative z-10 flex min-h-dvh flex-col px-5 py-6 sm:px-10">
        <div className="flex items-center justify-between gap-3">
          <Link to="/" aria-label="MicroAgent home" className="w-fit rounded-2xl bg-white/85 px-3 py-2 shadow-soft backdrop-blur-xl">
            <Logo />
          </Link>
          <SceneThemeToggle theme={theme} onToggle={toggleTheme} />
        </div>
        <div className="flex flex-1 items-center justify-center py-8 lg:justify-start lg:pl-[7vw]">
          <motion.div initial={reduce ? false : { opacity: 0, y: 18 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }} className="w-full max-w-[440px] rounded-3xl border border-white/70 bg-white/90 p-7 shadow-lift backdrop-blur-xl sm:p-9">
            <h1 className="text-3xl font-semibold text-burgundy-950">{title}</h1>
            {subtitle ? <p className="mt-2 text-[15px] text-mist-600">{subtitle}</p> : null}
            <div className="mt-8">{children}</div>
            {footer ? <div className="mt-6 text-center text-sm text-mist-600">{footer}</div> : null}
          </motion.div>
        </div>
      </div>
    </div>
  );
}
