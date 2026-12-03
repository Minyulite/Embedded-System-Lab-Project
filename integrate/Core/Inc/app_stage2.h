#ifndef APP_STAGE2_H
#define APP_STAGE2_H

/* Stage 2 sends a small telemetry frame over STM32 USART1 once per second.
 * The original app_stage1.c continues measuring sensors and printing USART2.
 */
void AppStage2_Init(void);
void AppStage2_Loop(void);

#endif /* APP_STAGE2_H */
