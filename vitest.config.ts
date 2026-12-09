import { AgentPlugin } from "@vitest-agent/plugin";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		AgentPlugin({
			console: {
				human: "stream",
				agent: "agent",
			},
			// Advisory targets one level above the hard thresholds below; a missed
			// target is reported as a verdict and never fails the run.
			coverageTargets: { lines: 90, functions: 90, statements: 90, branches: 85 },
		}),
	],
	test: {
		projects: [
			{
				extends: true,
				test: {
					name: "@savvy-web/github-action-template",
					environment: "node",
					// Placement (`unit/` or `integration/*.int.test.ts`) is asserted by
					// `__test__/unit/structure.test.ts`; a file outside this glob is
					// never collected.
					include: ["__test__/**/*.{test,spec}.{ts,tsx,js,jsx}"],
					exclude: [...configDefaults.exclude, "__test__/{fixtures,snapshots,utils}/**"],
				},
			},
		],
		tags: [...AgentPlugin.TAGS],
		// `.repos/` holds read-only vendored upstream source (see /silk:repos).
		// It ships hundreds of its own `*.test.ts` files that are not this
		// repo's tests; vitest's defaults do not know about it.
		exclude: [...configDefaults.exclude, "**/.repos/**"],
		pool: "forks",
		globalSetup: ["vitest.setup.ts"],
		coverage: {
			provider: "v8",
			// Hard gate, applied to every `--coverage` run (`ci:test`, `test:coverage`).
			thresholds: { lines: 80, functions: 80, statements: 80, branches: 75 },
			// Score never-imported src files as 0% instead of silently omitting them.
			include: ["src/**/*.ts"],
			exclude: [],
		},
	},
});
