import { afterEach, beforeEach, vi } from 'vitest'

// Route fixtures explicitly configure a trusted origin; localhost request URLs
// remain useful for offline tests but never select payment/token destinations.
beforeEach(() => vi.stubEnv('NEXTAUTH_URL', 'https://grubano.com'))
afterEach(() => vi.unstubAllEnvs())
