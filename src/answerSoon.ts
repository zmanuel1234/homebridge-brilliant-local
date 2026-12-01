// HomeKit logs "slow to respond" when a command takes over 3 s (and gives up at 9 s). A switch
// that misses a reply, or a scene with many lights queued on one radio, can take longer. So Home
// gets its answer within ANSWER_MS: the command's own result if it's done by then (success, or
// "No Response" at once), otherwise "done", while the command finishes in the background and a
// late failure is shown through `onLate` (the light shows No Response until it reports again).
export const ANSWER_MS = 2500;

export function answerSoon(work: Promise<void>, onLate: (err: unknown) => void, ms = ANSWER_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const timer = setTimeout(() => {
      answered = true;
      resolve();
    }, ms);
    work.then(
      () => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        resolve();
      },
      (err: unknown) => {
        if (answered) return onLate(err);
        answered = true;
        clearTimeout(timer);
        reject(err);
      },
    ).catch(() => {}); // onLate itself threw: nothing more to tell
  });
}
