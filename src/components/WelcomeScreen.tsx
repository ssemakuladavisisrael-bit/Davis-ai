import React from 'react';
import { Sparkles, ArrowRight, ShieldCheck } from 'lucide-react';

interface WelcomeScreenProps {
  onSelectPrompt: (prompt: string) => void;
  hasApiKey: boolean;
  onOpenHelp: () => void;
  onOpenImageStudio?: () => void;
  onOpenVideoStudio?: (topic?: string) => void;
  onOpenCourseworkVideo?: () => void;
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
  onSelectPrompt,
  hasApiKey,
  onOpenHelp,
}) => {
  const starters = [
    "Explain a difficult topic in simple terms.",
    "Help me plan and build an AI-powered project.",
    "Research a person, company, or current topic using public sources.",
  ];

  return (
    <div className="flex-1 flex flex-col items-center justify-center px-4 py-8 sm:px-8 max-w-3xl mx-auto w-full">
      <div className="text-center mb-8 space-y-4">
        <div className="relative inline-flex items-center justify-center">
          <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl bg-gradient-to-tr from-indigo-700 via-indigo-600 to-indigo-500 shadow-xl shadow-indigo-500/25 flex items-center justify-center text-white">
            <span className="font-extrabold text-2xl sm:text-3xl tracking-tight">D</span>
            <Sparkles className="w-5 h-5 absolute -top-1.5 -right-1.5 text-amber-300" />
          </div>
        </div>
        <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
          How can <span className="bg-gradient-to-r from-indigo-600 to-indigo-800 bg-clip-text text-transparent">Davis AI</span> help?
        </h1>
        <p className="text-sm sm:text-base text-slate-500 max-w-xl mx-auto">
          Ask anything. Davis AI can help you think, create, research, learn, and build — all from one conversation.
        </p>
        {!hasApiKey && (
          <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-xs font-medium">
            <span>AI connection needs setup</span>
            <button onClick={onOpenHelp} className="text-indigo-700 underline font-semibold hover:text-indigo-900">
              View guide
            </button>
          </div>
        )}
      </div>

      <div className="w-full max-w-2xl space-y-2">
        {starters.map((prompt) => (
          <button
            key={prompt}
            onClick={() => onSelectPrompt(prompt)}
            className="group w-full flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-left text-sm text-slate-600 shadow-sm transition hover:border-indigo-200 hover:bg-indigo-50/40 hover:text-slate-900"
          >
            <span>{prompt}</span>
            <ArrowRight className="h-4 w-4 shrink-0 text-slate-300 transition group-hover:translate-x-0.5 group-hover:text-indigo-600" />
          </button>
        ))}
      </div>

      <div className="mt-8 flex items-center gap-2 text-[11px] text-slate-400">
        <ShieldCheck className="h-3.5 w-3.5" />
        <span>Your conversations stay private to your account.</span>
      </div>
    </div>
  );
};
