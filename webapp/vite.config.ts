import { sveltekit } from '@sveltejs/kit/vite';
import { svelteKitConfig } from './sveltekit.config';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, process.cwd(), 'VITE_');
	const garmApiUrl = env.VITE_GARM_API_URL?.trim() || 'http://localhost:9997';

	return {
		plugins: [tailwindcss(), sveltekit(svelteKitConfig)],
		server: {
			proxy: {
				// Proxy API calls to GARM backend
				'/api': {
					target: garmApiUrl,
					changeOrigin: true,
					ws: true,
					secure: false
				}
			}
		}
	};
});

