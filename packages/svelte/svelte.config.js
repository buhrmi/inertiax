import { vitePreprocess } from '@sveltejs/vite-plugin-svelte'

const config = {
  preprocess: vitePreprocess(),
  compilerOptions: {
    // `Frame` uses top-level `await` to resolve a frame's `initialPage`
    // component during SSR.
    experimental: { async: true },
  },
}

export default config
