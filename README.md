# Postroom

A single-owner social video uploader with a static browser interface and a scheduled GitHub Actions publisher. The private GitHub repository is the queue and media store; the site itself has no application server.

## Tech stack

- **Frontend:** static HTML, CSS, and browser JavaScript. No framework, build step, local Node.js, or server-side app.
- **Hosting:** Vercel static hosting from this GitHub repository (GitHub Pages can also serve the static files).
- **Queue and media:** private GitHub repository Contents API, with a per-session fine-grained GitHub token held only in browser memory.
- **Scheduler/publisher:** Python 3 standard library in a GitHub Actions workflow, checking every five minutes.
- **Platform APIs:** Meta Graph API for Instagram Reels and Facebook Page videos; YouTube Data API v3 resumable upload.

## First-time setup

1. Create a **private** GitHub repository and put this project on its default branch.
2. In **Settings → Actions → General → Workflow permissions**, allow the `GITHUB_TOKEN` to read and write repository contents. The workflow requests only `contents: write` so it can save publish results back to the queue.
3. Add the platform credentials below under **Settings → Secrets and variables → Actions → New repository secret**. The website cannot read GitHub secret values; a green workspace connection only confirms the repo is reachable.
4. Enable Actions for the repository. Scheduled workflows can be delayed by GitHub and require the workflow to exist on the default branch.
5. Import the repository into Vercel as a static site. Leave the build command blank and set the output directory to `.`. No environment variables or Vercel functions are needed.
6. Open the deployed site. Connect the private repository with a fine-grained token scoped to this repository and **Contents: Read and write**. The token is kept in memory for the browser session and is cleared on reload/close.

### Required Actions secrets

| Secret | Used for |
| --- | --- |
| `META_PAGE_ACCESS_TOKEN` | Meta Page access token with the publishing permissions below, and access to the connected Instagram professional account |
| `META_PAGE_ID` | Facebook Page numeric ID |
| `META_IG_USER_ID` | Instagram professional account ID linked to that Page |
| `YT_CLIENT_ID` | Google OAuth client ID for a YouTube channel owner |
| `YT_CLIENT_SECRET` | Google OAuth client secret |
| `YT_REFRESH_TOKEN` | Long-lived refresh token with YouTube upload scope |

Meta publishing requires a Page access token with `pages_manage_posts`, `pages_read_engagement`, and `pages_show_list`, plus Instagram content publishing access (`instagram_basic` and `instagram_content_publish`). Confirm the account can publish via the Meta app and has completed any required Page Publishing Authorization. Instagram publishing uses the Meta resumable upload endpoint, so video bytes remain in the private repository until the scheduled run.

YouTube requires OAuth consent from the channel owner and the `https://www.googleapis.com/auth/youtube.upload` scope. Keep the refresh token and client secret in GitHub Actions secrets only. The worker publishes YouTube videos as public at their scheduled time.

This repository does not implement the social networks’ app registration, OAuth consent screens, or credential issuance. Create/configure your Meta and Google developer apps and obtain credentials for your own accounts before scheduling posts.

## Queue behavior

- Pick a video (up to 100 MB), title, description, one or more platforms, and a future time in your local timezone. The browser stores the schedule in UTC.
- The browser writes media to `media/` and one JSON record to `queue/posts/`. These are normal commits in the private repository; deleting media files later does not remove older copies from Git history.
- The Action checks every five minutes. GitHub says scheduled events can be delayed or dropped during high load; the selected time is therefore best-effort, not an exact guarantee.
- Each platform has its own state: scheduled, publishing, published, failed, needs review, or cancelled. One platform can succeed while another fails.
- You can cancel destinations while their state is still scheduled. Once publishing starts, do not assume cancellation can stop a platform upload.
- Temporary API failures are retried on later Action runs, up to four attempts. Unclear outcomes after an external publish request are marked **needs review**, avoiding an automatic duplicate. Check the platform before manually retrying those posts.
- Queue results refresh when the app is opened or when the refresh control is selected.

## API references

- [Instagram Content Publishing](https://developers.facebook.com/documentation/instagram-platform/content-publishing)
- [Meta Page Videos](https://developers.facebook.com/docs/graph-api/reference/page/videos/)
- [YouTube resumable uploads](https://developers.google.com/youtube/data/guides/using_resumable_upload_protocol)
- [GitHub Actions schedule events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
- [GitHub Contents API](https://docs.github.com/en/rest/repos/contents)
