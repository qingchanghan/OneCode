import type { OneCodeAPI } from './index'

declare global {
  interface Window {
    onecode: OneCodeAPI
  }
}

export {}
