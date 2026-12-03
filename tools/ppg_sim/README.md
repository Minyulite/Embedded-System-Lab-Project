# ppg_sim: offline test bench for the PPG algorithm

`integrate/Core/Src/ppg_proc.c` has no HAL calls, so the same file runs on the
STM32 and on a PC. This tool runs it against synthetic signals, or against
samples you recorded from the real sensor.

## Build

```sh
gcc -O2 -Iintegrate/Core/Inc tools/ppg_sim/ppg_sim.c integrate/Core/Src/ppg_proc.c -lm -o ppg_sim
```

Run the command from the repository root.

## Synthetic scenarios

```sh
./ppg_sim        # summary table: legacy algorithm vs new, exit code 1 on failure
./ppg_sim -v     # also one line per simulated second
```

Synthetic data only shows that the logic behaves as designed: it is a model,
not a finger. Real accuracy still has to be checked on the device.

## Record and replay real data

1. In `integrate/Core/Src/app_stage1.c`, set `#define PPG_RAW_LOG 1`, then
   build and flash.
2. Capture the ST-LINK virtual COM port (USART2, 115200 8N1) to a file. Each
   sample arrives as a line `R,<ir>,<red>`. Each FIFO overflow arrives as
   `GAP,<lost>`. The once-per-second debug lines are ignored on replay.
3. Replay the file:

   ```sh
   ./ppg_sim capture.txt
   ```

Useful recordings: finger still for 2 min, no finger, finger moving, and finger
pressed hard. Compare the BPM with a smartwatch worn at the same time.

## Where to tune

| What | Where |
|---|---|
| Finger on/off level (raw counts) | `PPG_FINGER_ON_COUNTS`, `PPG_FINGER_OFF_COUNTS` in `ppg_proc.h` |
| LED currents | `MAX_LED_IR_CURRENT`, `MAX_LED_RED_CURRENT` in `app_stage1.c` |
| SpO2 one-point offset | `PPG_SPO2_OFFSET` in `ppg_proc.h`. Set it to (smartwatch SpO2 − displayed SpO2), averaged over a few minutes at rest. |
| Detector constants | `#define`s at the top of `ppg_proc.c` |

SpO2 remains an uncalibrated estimate. An offset fitted to a smartwatch at
rest does not make it a medical measurement.
