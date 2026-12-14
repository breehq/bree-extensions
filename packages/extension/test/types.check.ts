import { workflowInstance, on } from "../src/index.js";
type State = { round: number };
type PR = { pull_request: { number: number } };
export const a = workflowInstance<State>({
  type: "pr",
  initial: () => ({ round: 0 }),
  on: [
    on.github("pull_request", { key: "k" }, async (ctx) => {
      const n: number = ctx.state.round;
      // @ts-expect-error unknown state field
      ctx.state.nope;
      void n;
    }),
    on.github<PR>("pull_request", { key: "k", id: "x" }, async (ctx) => {
      const n: number = ctx.event.payload.pull_request.number;
      void n;
      ctx.state.round;
    }),
    on.timer("t", (ctx) => { ctx.state.round += 1; }),
  ],
});
