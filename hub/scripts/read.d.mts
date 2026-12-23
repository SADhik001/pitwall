import type { Feed, Said, Step } from '../types'
export function kindOf(name: string): string
export function applyPlan(steps: Step[], input: { items?: Step[]; advance?: boolean; done?: number[]; start?: number }): Step[]
export function readTranscript(text: string): { jobs: { what: string; state: string; model: string; effort: string }[]; steps: Step[]; said: string; options: string[]; thread: Said[]; feed: Feed[] }
export function readCodexRun(text: string): { state: string; said: string; model: string; effort: string; feed: Feed[] }
