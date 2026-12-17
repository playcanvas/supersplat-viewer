import { KeyboardMouseSource, Vec3 } from 'playcanvas';

import { damp } from '../../core/math';
import type { Global } from '../../types';
import { DISPLACEMENT_SCALE, flipZForOrbit, screenToWorld } from '../shared';
import type { CameraInputFrame, InputDevice, UpdateContext } from '../shared';

const tmpV1 = new Vec3();
const tmpV2 = new Vec3();
const keyMove = new Vec3();
const flyKeyVelocity = new Vec3();
const panMove = new Vec3();
const mouseRotate = new Vec3();
const wheelMove = new Vec3();

type KeyboardInternals = {
    _keyNow: number[];
    _onKeyDown: (event: KeyboardEvent) => void;
    _onKeyUp: (event: KeyboardEvent) => void;
};

type PointerInternals = {
    _button: number[];
    _pointerId: number;
    _clearButtons: () => void;
    _onPointerDown: (event: PointerEvent) => void;
    deltas: { button: { append: (value: number[]) => void } };
};

// whether a key goes to a field being typed in
const isTyping = (target: EventTarget | null) =>
    target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'));

// Patch keydown / keyup so meta-key combinations don't leave keys stuck on
// macOS (the OS swallows keyup for any key released while Cmd is held), and so
// keydown is turned away while the host has input disabled: the engine source
// listens on window, so this is the only place a key can be refused.
const patchKeyboardMeta = (desktopInput: KeyboardInternals, accepts: (event: KeyboardEvent) => boolean) => {
    const origOnKeyDown = desktopInput._onKeyDown;
    desktopInput._onKeyDown = (event: KeyboardEvent) => {
        if (!accepts(event)) return;
        if (event.key === 'Meta') {
            desktopInput._keyNow.fill(0);
        } else if (!event.metaKey) {
            origOnKeyDown(event);
        }
    };

    const origOnKeyUp = desktopInput._onKeyUp;
    desktopInput._onKeyUp = (event: KeyboardEvent) => {
        if (event.key === 'Meta') {
            desktopInput._keyNow.fill(0);
        } else if (!event.metaKey) {
            origOnKeyUp(event);
        }
    };
};

class KeyboardMouseDevice implements InputDevice {
    /**
     * For an authoring tool's view while it edits: keys typed into its fields, or taken by its own
     * controls, don't move the view, nor does a press its widgets took ({@link release}).
     */
    edit = false;

    moveSpeed = 4;

    orbitSpeed = 18;

    wheelSpeed = 0.06;

    mouseRotateSensitivity = 0.5;

    flyMoveAccelerationDamping = 0.992;

    flyMoveDecelerationDamping = 0.993;

    private _source: KeyboardMouseSource = new KeyboardMouseSource();

    private _global: Global | null = null;

    /** Running WASD/QE/arrow direction (sum of key states). */
    private _axis = new Vec3();

    /** Running button-held state per index: [LMB, MMB, RMB]. */
    private _buttons: [number, number, number] = [0, 0, 0];

    private _shift = 0;

    private _ctrl = 0;

    private _jump = 0;

    private _flyKeyVelocity = new Vec3();

    // release every held key when the host disables input, so none can stick; the
    // releases reach `update` as ordinary deltas and unwind the running axis
    private _onInputEnabled = (enabled: boolean) => {
        if (!enabled) {
            (this._source as unknown as KeyboardInternals)._keyNow.fill(0);
        }
    };

    /**
     * Get the underlying source so other code (PointerLockManager) can
     * toggle its private pointer-lock flag, which gates how it consumes
     * mouse-delta events.
     *
     * @returns The PlayCanvas KeyboardMouseSource backing this device.
     */
    get source(): KeyboardMouseSource {
        return this._source;
    }

    attach(canvas: HTMLCanvasElement, global: Global): void {
        this._global = global;
        patchKeyboardMeta(
            this._source as unknown as KeyboardInternals,
            (event) => global.state.inputEnabled && !(this.edit && (event.defaultPrevented || isTyping(event.target)))
        );
        if (this.edit) {
            // a press a widget's listener took before this one's
            const source = this._source as unknown as PointerInternals;
            const onPointerDown = source._onPointerDown;
            source._onPointerDown = (event: PointerEvent) => {
                if (!event.defaultPrevented) onPointerDown(event);
            };
        }
        this._source.attach(canvas);
        global.events.on('inputEnabled:changed', this._onInputEnabled);
    }

    /**
     * Lets go of the press under way, as when an authoring tool's widget takes it after this has:
     * the view stops following the pointer until the next press.
     */
    release(): void {
        const source = this._source as unknown as PointerInternals;
        source._clearButtons();
        source.deltas.button.append(source._button);
        source._pointerId = -1;
    }

    detach(): void {
        this._global?.events.off('inputEnabled:changed', this._onInputEnabled);
        this._source.detach();
        this._global = null;
    }

    update(ctx: UpdateContext, frame: CameraInputFrame): void {
        const { keyCode } = KeyboardMouseSource;
        const { key, button, mouse, wheel } = this._source.read();
        const { events } = this._global!;

        // accumulate running input state
        this._axis.add(
            tmpV1.set(
                key[keyCode.D] - key[keyCode.A] + (key[keyCode.RIGHT] - key[keyCode.LEFT]),
                key[keyCode.E] - key[keyCode.Q],
                key[keyCode.W] - key[keyCode.S] + (key[keyCode.UP] - key[keyCode.DOWN])
            )
        );
        this._jump += key[keyCode.SPACE];
        this._shift += key[keyCode.SHIFT];
        this._ctrl += key[keyCode.CTRL];
        const n = Math.min(button.length, this._buttons.length);
        for (let i = 0; i < n; i++) {
            this._buttons[i] += button[i];
        }

        const { isFly, isWalk, isFirstPerson, gamingControls, dt, distance, cameraComponent, mode, touchCount } = ctx;
        const pan = this._buttons[2] || +(button[2] === -1) || +(touchCount > 1);

        // auto-move cancellation and requestFirstPerson events (driven by keyboard axes)
        if (isWalk && (this._axis.x !== 0 || this._axis.z !== 0)) {
            events.fire('navigateCancel');
        }
        if (isFly && (this._axis.x !== 0 || this._axis.y !== 0 || this._axis.z !== 0)) {
            events.fire('navigateCancel');
        }
        if (isFly && wheel[0] !== 0) {
            events.fire('navigateCancel');
        }
        if (isFly && (gamingControls || pan) && (mouse[0] !== 0 || mouse[1] !== 0)) {
            events.fire('navigateCancel');
        }
        if (!isFirstPerson && this._axis.length() > 0) {
            events.fire('inputEvent', 'requestFirstPerson');
        }

        const orbitFactor = isFirstPerson ? cameraComponent.fov / 120 : 1;

        const { deltas } = frame;

        // move (WASD + mouse-drag pan + wheel)
        const v = tmpV1.set(0, 0, 0);
        keyMove.copy(this._axis);
        if (isWalk) {
            // In walk mode normalize only horizontal axes so jump doesn't
            // reduce horizontal speed.
            keyMove.y = 0;
        }
        keyMove.normalize();
        const shiftMul = isWalk ? 2 : 4;
        const ctrlMul = isWalk ? 0.5 : 0.25;
        const speed = this.moveSpeed * (this._shift ? shiftMul : this._ctrl ? ctrlMul : 1);
        keyMove.mulScalar(speed);
        if (isFly) {
            flyKeyVelocity.copy(keyMove);
            const damping =
                flyKeyVelocity.lengthSq() > this._flyKeyVelocity.lengthSq()
                    ? this.flyMoveAccelerationDamping
                    : this.flyMoveDecelerationDamping;
            this._flyKeyVelocity.lerp(this._flyKeyVelocity, flyKeyVelocity, damp(damping, dt));
            if (flyKeyVelocity.lengthSq() === 0 && this._flyKeyVelocity.lengthSq() < 1e-4) {
                this._flyKeyVelocity.set(0, 0, 0);
            }
            keyMove.copy(this._flyKeyVelocity);
        } else {
            this._flyKeyVelocity.set(0, 0, 0);
        }
        v.add(tmpV2.copy(keyMove).mulScalar((isFirstPerson ? 1 : 0) * dt));
        if (isWalk) {
            // Pass jump signal as raw Y; WalkController uses move[1] > 0 as
            // a boolean trigger.
            v.y = this._jump > 0 ? 1 : 0;
        }
        screenToWorld(cameraComponent, mouse[0], mouse[1], distance, panMove);
        v.add(panMove.mulScalar(pan));
        wheelMove.set(0, 0, -wheel[0]);
        v.add(wheelMove.mulScalar(this.wheelSpeed * DISPLACEMENT_SCALE));
        deltas.move.append([v.x, v.y, flipZForOrbit(mode, v.z)]);

        // rotate (mouse-drag, masked when in pan mode)
        v.set(0, 0, 0);
        mouseRotate.set(mouse[0], mouse[1], 0);
        v.add(
            mouseRotate.mulScalar(
                (1 - pan) * this.orbitSpeed * orbitFactor * this.mouseRotateSensitivity * DISPLACEMENT_SCALE
            )
        );
        deltas.rotate.append([v.x, v.y, v.z]);
    }
}

export { KeyboardMouseDevice };
