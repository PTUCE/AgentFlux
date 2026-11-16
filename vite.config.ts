import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({ plugins: [react()], server: { port: 5173, strictPort: true, proxy: { '/crm': 'http://127.0.0.1:4310', '/api': 'http://127.0.0.1:4310' } }, build: { outDir: 'dist' } });
