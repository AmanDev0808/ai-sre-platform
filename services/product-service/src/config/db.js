import mongoose from 'mongoose';

const READY_STATE_LABELS = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

function normalizeReadyState(readyState) {
  return READY_STATE_LABELS[readyState] ? readyState : 0;
}

/**
 * Returns the current Mongoose connection state as a human-readable string.
 */
export function getDbStatus() {
  return READY_STATE_LABELS[mongoose.connection.readyState] ?? 'unknown';
}

/**
 * Synchronizes db_connection_state gauge with Mongoose connection transitions.
 * Returns an unbind function to detach listeners cleanly in tests.
 */
export function bindDbMetrics(metrics, connection = mongoose.connection) {
  if (!metrics?.dbConnectionState || !connection) {
    return () => {};
  }

  const syncFromConnection = () => {
    metrics.dbConnectionState.set(normalizeReadyState(connection.readyState));
  };

  const handlers = {
    connecting: () => metrics.dbConnectionState.set(2),
    connected: () => metrics.dbConnectionState.set(1),
    reconnected: () => metrics.dbConnectionState.set(1),
    disconnecting: () => metrics.dbConnectionState.set(3),
    disconnected: () => metrics.dbConnectionState.set(0),
    close: () => metrics.dbConnectionState.set(0),
    error: syncFromConnection,
  };

  syncFromConnection();

  for (const [event, handler] of Object.entries(handlers)) {
    connection.on(event, handler);
  }

  return () => {
    for (const [event, handler] of Object.entries(handlers)) {
      connection.off?.(event, handler);
    }
  };
}

/**
 * Attaches structured lifecycle logging to Mongoose connection transitions.
 * Error events report the actual connection state instead of assuming disconnection.
 */
export function bindDbLogging(logger, connection = mongoose.connection) {
  if (!logger || !connection) {
    return () => {};
  }

  const handlers = {
    connecting: () => logger.info({ dbState: 2, dbStatus: 'connecting' }, 'Connecting to MongoDB'),
    connected: () => logger.info({ dbState: 1, dbStatus: 'connected' }, 'Connected to MongoDB'),
    reconnected: () => logger.info({ dbState: 1, dbStatus: 'connected' }, 'Reconnected to MongoDB'),
    disconnecting: () =>
      logger.info({ dbState: 3, dbStatus: 'disconnecting' }, 'Disconnecting from MongoDB'),
    disconnected: () =>
      logger.warn({ dbState: 0, dbStatus: 'disconnected' }, 'MongoDB disconnected'),
    close: () => logger.info({ dbState: 0, dbStatus: 'disconnected' }, 'MongoDB connection closed'),
    error: (err) => {
      const state = normalizeReadyState(connection.readyState);
      logger.error(
        {
          err,
          dbState: state,
          dbStatus: READY_STATE_LABELS[state] ?? 'unknown',
        },
        'MongoDB connection error'
      );
    },
  };

  for (const [event, handler] of Object.entries(handlers)) {
    connection.on(event, handler);
  }

  return () => {
    for (const [event, handler] of Object.entries(handlers)) {
      connection.off?.(event, handler);
    }
  };
}

/**
 * Connects to MongoDB (products_db) and attaches lifecycle listeners for observability.
 */
export async function connectDB(uri, logger, { metrics } = {}) {
  bindDbMetrics(metrics);
  bindDbLogging(logger);

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5000,
  });
}

/**
 * Gracefully closes the MongoDB connection.
 */
export async function disconnectDB(logger) {
  if (mongoose.connection.readyState !== 0) {
    logger?.info({ dbStatus: getDbStatus() }, 'Graceful MongoDB disconnection initiated');
    await mongoose.disconnect();
    logger?.info({ dbStatus: getDbStatus() }, 'Graceful MongoDB disconnection completed');
  }
}
