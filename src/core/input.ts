/** Клавиатура, мышь и касания сводятся к одному состоянию. */
export class Input {
  private down = new Set<string>();
  private hit = new Set<string>();
  private up = new Set<string>();
  lookX = 0;
  lookY = 0;
  wheel = 0;
  stick = { x: 0, y: 0 };
  locked = false;
  /** Браузер не даёт захватить мышь: управляем без захвата. */
  soft = false;
  private fails = 0;
  touch = false;
  enabled = false;
  sens = 1;
  onLock: ((l: boolean) => void) | null = null;

  constructor(private el: HTMLElement) {
    addEventListener('keydown', (e) => {
      if (e.repeat || e.ctrlKey || e.metaKey) return;
      if (this.enabled && ['Space', 'Tab', 'KeyE', 'KeyF', 'KeyQ', 'KeyR', 'KeyG'].includes(e.code)) e.preventDefault();
      this.press(e.code);
    });
    addEventListener('keyup', (e) => this.release(e.code));
    addEventListener('blur', () => this.clear());
    el.addEventListener('mousedown', (e) => {
      if (!this.enabled || this.touch) return;
      if (!this.locked && !this.soft) return this.lock();
      this.press('Mouse' + e.button);
    });
    addEventListener('mouseup', (e) => this.release('Mouse' + e.button));
    addEventListener('contextmenu', (e) => this.enabled && e.preventDefault());
    addEventListener('mousemove', (e) => {
      if (!this.locked && !(this.soft && this.enabled)) return;
      // Chrome изредка присылает гигантский рывок сразу после захвата
      if (Math.abs(e.movementX) > 400 || Math.abs(e.movementY) > 400) return;
      this.lookX += e.movementX * 0.0021 * this.sens;
      this.lookY += e.movementY * 0.0021 * this.sens;
    });
    addEventListener('wheel', (e) => { if (this.enabled) this.wheel += Math.sign(e.deltaY); }, { passive: true });
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === el;
      if (this.locked) this.fails = 0;
      else this.clear();
      this.onLock?.(this.locked);
    });
  }
  lock() {
    if (this.touch) return;
    try {
      const p = this.el.requestPointerLock() as unknown as Promise<void> | undefined;
      p?.catch?.(() => this.failed());
    } catch {
      this.failed();
    }
  }
  private failed() {
    // одиночный отказ бывает сразу после Esc; три подряд — захвата тут не будет
    if (++this.fails >= 3) this.soft = true;
  }
  get ready() {
    return this.locked || this.soft || this.touch;
  }
  unlock() {
    if (document.pointerLockElement) document.exitPointerLock();
  }
  press(c: string) {
    if (!this.down.has(c)) this.hit.add(c);
    this.down.add(c);
  }
  release(c: string) {
    if (this.down.delete(c)) this.up.add(c);
  }
  held = (c: string) => this.down.has(c);
  pressed = (c: string) => this.hit.has(c);
  released = (c: string) => this.up.has(c);
  get moveX() {
    return (this.held('KeyD') || this.held('ArrowRight') ? 1 : 0) - (this.held('KeyA') || this.held('ArrowLeft') ? 1 : 0) + this.stick.x;
  }
  get moveY() {
    return (this.held('KeyW') || this.held('ArrowUp') ? 1 : 0) - (this.held('KeyS') || this.held('ArrowDown') ? 1 : 0) + this.stick.y;
  }
  clear() {
    for (const c of this.down) this.up.add(c);
    this.down.clear();
    this.hit.clear();
    this.stick.x = this.stick.y = 0;
  }
  endFrame() {
    this.hit.clear();
    this.up.clear();
    this.lookX = this.lookY = this.wheel = 0;
  }
}
