import 'dotenv/config';
import express from 'express';
import cors, { CorsOptions } from 'cors';
import router from './routes';

const app = express();
const PORT = process.env.PORT || 3000;

// Disable Express fingerprinting header
app.disable('x-powered-by');

// Defensive HTTP Security Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  
  // API Content Security Policy: JSON/data API disallows script execution or framing
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");

  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Configure CORS origin policy
export function getCorsOriginValidator(): (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => void {
  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    // Development mode: permit local dev origins
    return (origin, callback) => {
      callback(null, true);
    };
  }

  // Production mode: strictly enforce explicitly configured origins from CORS_ORIGIN
  const rawOrigins = process.env.CORS_ORIGIN || '';
  const allowedOrigins = rawOrigins
    .split(',')
    .map(o => o.trim())
    .filter(o => o.length > 0);

  if (allowedOrigins.length === 0) {
    console.warn('[SECURITY WARNING] CORS_ORIGIN is not configured in production. Rejecting all cross-origin requests (fail-closed).');
  }

  return (origin, callback) => {
    // Allow non-browser requests (e.g. server-to-server or tools with no Origin header)
    if (!origin) {
      return callback(null, true);
    }

    if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      // Reject origin: passing false prevents Access-Control-Allow-Origin from being set
      callback(null, false);
    }
  };
}

const corsOptions: CorsOptions = {
  origin: getCorsOriginValidator(),
  optionsSuccessStatus: 200,
  credentials: true
};

app.use(cors(corsOptions));
app.use(express.json());
app.use('/api', router);

// Error handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err.name === 'MulterError' || err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File size exceeds the 50MB limit' });
  }
  // Log error stack internally
  console.error('[Internal Error]:', err.message);
  // Return consistent structured generic error, never leaking stack trace or secrets
  res.status(500).json({ error: 'Internal server error' });
});

const HOST = '0.0.0.0';

if (process.env.NODE_ENV !== 'test') {
  app.listen(Number(PORT), HOST, () => {
    console.log(`TrueVault Backend running on http://${HOST}:${PORT}`);
  });
}

export default app;
