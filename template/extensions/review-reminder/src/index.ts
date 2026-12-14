import { workflowInstance, extension, isActionError, notCausedBySelf, on } from "@breehq/extension";
import { endOnClose, notDraft, prKeys, type PullRequestEvent, type PullRequestReviewEvent } from "@breehq/github";

const CHANNEL = "C0ENG000000";

type State = { repository: string; number: number; title: string; reviewers: string[]; reminded: boolean };

/** When a pull request in acme/api has waited a day for review, ping its reviewers in #eng. */
export default extension({
  name: "review-reminder",
  permissions: {
    repositories: ["acme/api"],
    github: { pull_requests: "read" },
    slack: { post: [CHANNEL] },
    people: { lookup: true },
  },
  workflowInstances: [
    workflowInstance<State>({
      type: "pull_request",
      on: [
        on.github<PullRequestEvent, State>(
          "pull_request",
          { id: "waiting", actions: ["opened", "ready_for_review", "review_requested"], where: { ...notDraft, ...notCausedBySelf }, key: prKeys.pull_request, start: true },
          (ctx) => {
            const pr = ctx.event.payload.pull_request;
            ctx.state = {
              repository: ctx.event.payload.repository.full_name,
              number: pr.number,
              title: pr.title,
              reviewers: (pr.requested_reviewers ?? []).map((r) => r.login),
              reminded: ctx.instance.new ? false : ctx.state.reminded,
            };
            if (ctx.state.reviewers.length === 0) return;
            ctx.timer("remind", { after: "1d" });
          },
        ),
        on.github<PullRequestReviewEvent, State>("pull_request_review", { id: "reviewed", actions: ["submitted"], key: prKeys.pull_request_review }, (ctx) => {
          ctx.cancelTimer("remind");
        }),
        on.github("pull_request", { id: "drafted", actions: ["converted_to_draft"], key: prKeys.pull_request }, (ctx) => {
          ctx.cancelTimer("remind");
        }),
        endOnClose("pull_request"),
        on.timer<State>("remind", async (ctx) => {
          const s = ctx.state;
          const mentions: string[] = [];
          for (const login of s.reviewers) {
            try {
              const { person } = await ctx.people.lookup({ github_login: login });
              mentions.push(person.slack_user ? `<@${person.slack_user}>` : login);
            } catch (e) {
              if (!isActionError(e, "not_found")) throw e;
              mentions.push(login);
            }
          }
          await ctx.slack.post({
            channel: CHANNEL,
            text: `${mentions.join(", ")}: <https://github.com/${s.repository}/pull/${s.number}|${s.repository}#${s.number}> (${s.title}) has waited a day for your review.`,
          });
          s.reminded = true;
        }),
      ],
    }),
  ],
});
