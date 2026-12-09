import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// base './' para funcionar no GitHub Pages (inclusive em subpasta /<repo>/)
// e ao abrir o build localmente a partir de um servidor estático.
export default defineConfig({
  plugins: [react()],
  base: './',
})
