import { EventEmitter } from 'node:events';

export type Unsubscribe = () => void;

/** Strongly-typed facade over Node's EventEmitter. */
export class TypedEventEmitter<Events extends { [K in keyof Events]: unknown }> {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  on<K extends keyof Events & string>(event: K, listener: (payload: Events[K]) => void): Unsubscribe {
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  /** Subscribes to every event; useful for fan-out transports such as SSE. */
  onAny(listener: <K extends keyof Events & string>(event: K, payload: Events[K]) => void): Unsubscribe {
    const wrapped = (event: string, payload: unknown): void =>
      listener(event as keyof Events & string, payload as Events[keyof Events & string]);
    this.emitter.on('*', wrapped);
    return () => this.emitter.off('*', wrapped);
  }

  emit<K extends keyof Events & string>(event: K, payload: Events[K]): void {
    this.emitter.emit(event, payload);
    this.emitter.emit('*', event, payload);
  }
}
