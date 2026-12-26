import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { sha256 } from "../src/util.ts";

function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function chooseCount(n: number, k: number): number {
	if (k < 0 || k > n) return 0;
	k = Math.min(k, n - k);
	let res = 1;
	for (let i = 1; i <= k; i++) res = (res * (n - k + i)) / i;
	return Math.round(res);
}

/**
 * Exact one-sided permutation test across replicates: H1 is mean(cand) > mean(champ).
 * Uses exact enumeration when C(nA+nB, nB) <= 50,000; falls back to seeded Monte Carlo.
 */
export function exactOneSidedPermP(champ: number[], cand: number[], mcIters = 50000, seed = 42): number {
	const nA = champ.length;
	const nB = cand.length;
	if (!nA || !nB) return 1;
	const obs = mean(cand) - mean(champ);
	const pool = [...champ, ...cand];
	const totalSum = pool.reduce((a, b) => a + b, 0);
	const n = pool.length;
	const combos = chooseCount(n, nB);

	if (combos <= 50000) {
		let ge = 0;
		let total = 0;
		const dfs = (start: number, picked: number, sumB: number) => {
			if (picked === nB) {
				total++;
				const diff = sumB / nB - (totalSum - sumB) / nA;
				if (diff >= obs - 1e-12) ge++;
				return;
			}
			const need = nB - picked;
			for (let i = start; i <= n - need; i++) dfs(i + 1, picked + 1, sumB + pool[i]);
		};
		dfs(0, 0, 0);
		return ge / total;
	}

	const r = rng(seed);
	let ge = 0;
	const arr = [...pool];
	for (let iter = 0; iter < mcIters; iter++) {
		for (let i = arr.length - 1; i > 0; i--) {
			const j = Math.floor(r() * (i + 1));
			[arr[i], arr[j]] = [arr[j], arr[i]];
		}
		let sumB = 0;
		for (let i = 0; i < nB; i++) sumB += arr[i];
		const diff = sumB / nB - (totalSum - sumB) / nA;
		if (diff >= obs - 1e-12) ge++;
	}
	return (ge + 1) / (mcIters + 1);
}

/**
 * Hierarchical 90% bootstrap CI for mean(cand) - mean(champ) over replicates and tasks.
 * Each matrix has shape [replicates][tasks], where cell [r][t] is the task score for replicate r.
 */
export function hierarchicalBootstrapCI90(
	champMatrix: number[][],
	candMatrix: number[][],
	iters = 5000,
	seed = 42,
): [number, number] {
	const rA = champMatrix.length;
	const rB = candMatrix.length;
	const nT = Math.min(champMatrix[0]?.length ?? 0, candMatrix[0]?.length ?? 0);
	if (!rA || !rB || !nT) return [0, 0];
	const r = rng(seed);
	const deltas: number[] = [];
	const tIdx = new Array<number>(nT);
	for (let it = 0; it < iters; it++) {
		for (let t = 0; t < nT; t++) tIdx[t] = Math.floor(r() * nT);
		let sumA = 0;
		for (let i = 0; i < rA; i++) {
			const row = champMatrix[Math.floor(r() * rA)];
			for (let t = 0; t < nT; t++) sumA += row[tIdx[t]];
		}
		let sumB = 0;
		for (let i = 0; i < rB; i++) {
			const row = candMatrix[Math.floor(r() * rB)];
			for (let t = 0; t < nT; t++) sumB += row[tIdx[t]];
		}
		deltas.push(sumB / (rB * nT) - sumA / (rA * nT));
	}
	deltas.sort((x, y) => x - y);
	const lo = deltas[Math.floor(0.05 * deltas.length)] ?? 0;
	const hi = deltas[Math.min(deltas.length - 1, Math.floor(0.95 * deltas.length))] ?? 0;
	return [lo, hi];
}

export interface Manifest {
	version: number;
	createdAt: string;
	files: Record<string, string>;
}

const SKIP_NOISE = /(^|\/)(__pycache__|\.pytest_cache|node_modules|\.git)(\/|$)|\.pyc$/;

function walkFiles(root: string, relTarget: string): string[] {
	const full = join(root, relTarget);
	if (!existsSync(full)) return [];
	if (statSync(full).isFile()) return [relTarget.split(sep).join("/")];
	const out: string[] = [];
	const walk = (d: string) => {
		for (const name of readdirSync(d).sort()) {
			const p = join(d, name);
			const rel = relative(root, p).split(sep).join("/");
			if (SKIP_NOISE.test(rel)) continue;
			if (statSync(p).isDirectory()) walk(p);
			else out.push(rel);
		}
	};
	walk(full);
	return out;
}

export function buildManifest(rootDir: string, targets: string[]): Manifest {
	const files: Record<string, string> = {};
	const all = [...new Set(targets.flatMap((t) => walkFiles(rootDir, t)))].sort();
	for (const rel of all) {
		files[rel] = sha256(readFileSync(join(rootDir, rel)));
	}
	return { version: 1, createdAt: new Date().toISOString(), files };
}

export function verifyManifest(rootDir: string, manifest: Manifest): string[] {
	const errs: string[] = [];
	for (const [rel, want] of Object.entries(manifest.files)) {
		const p = join(rootDir, rel);
		if (!existsSync(p)) {
			errs.push(`missing frozen file: ${rel}`);
			continue;
		}
		const got = sha256(readFileSync(p));
		if (got !== want) errs.push(`hash mismatch: ${rel} (expected ${want.slice(0, 12)}, got ${got.slice(0, 12)})`);
	}
	return errs;
}
