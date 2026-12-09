import path from 'node:path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const devResourcesDir = path.resolve(__dirname, '../resources').replace(/\\/g, '/')

export default defineConfig(({ command }) => {
  // 开发模式下自动定位本仓库的 resources 目录，避免在 .env.development 里写死作者本机盘符
  if (command === 'serve' && !process.env.VITE_DEV_RESOURCES) {
    process.env.VITE_DEV_RESOURCES = devResourcesDir
  }
  return {
    plugins: [vue()],
    base: './',
    server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: true,
    watch: {
      // 编辑器原子写产生的 *.tmpdir 临时目录会让 chokidar 在 Windows 上
      // EBUSY 崩溃整个 dev 服务器，直接忽略这类目录
      ignored: ['**/*.tmpdir/**', '**/.vite/**'],
    },
    fs: {
      allow: ['..'], // 允许前端访问项目根目录下的 resources/（提取产物）
    },
  },
    build: {
      outDir: 'dist',
      chunkSizeWarningLimit: 1600,
    },
  }
})
