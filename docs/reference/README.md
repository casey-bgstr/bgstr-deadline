# Reference docs

Vendor and API documentation kept next to the code so anyone (or any AI) editing it can
check the real behavior instead of guessing. Internal use only: these are copies of third-party
docs, so this repo stays private. Files are kept byte-for-byte as they sit in Casey's
`Deadline\Docs` folder; to update one, replace the file and commit.

| File | Covers | Check it when changing |
|---|---|---|
| `AE_Scripting_Agent_Context.md` | AE scripting API: object model, render queue, output modules, enums, match names | The submitter or Notch Encoder (any `.jsx`) |
| `AE Javascript.md` | ExtendScript (ES3) language basics and limits | Any `.jsx`: no `let`, arrows, `forEach`, JSON without polyfill |
| `AERender Documentation.md` | aerender arguments (`-rqindex`, `-mfr`, `-continueOnMissingFootage`...), multi-machine rendering, render-only node | The AfterEffects plugin's command line, MMR behavior |
| `Deadline Documentation.txt` | Deadline's After Effects plugin: submission options, plugin config, job info | The AfterEffects plugin or the submitter's plugin info keys |
| `Deadline Command Line Submission.txt` | `deadlinecommand` job and plugin info files, all job info keys, `-SubmitMultipleJobs` | The submitter's job files, batch submission, any job key (see also docs/job-keys.md) |
| `FFMPEG Codecs, Decoders and Encoder.txt` | libavcodec options per codec (ProRes, Hap, x264...) | FFmpeg plugin, FFmpegPostRender presets |
| `ffmpeg_ProRes_Documentation.txt` | ProRes profiles, pixel formats, prores_ks settings | ProRes presets |
| `FFmpeg_Concatenate.txt` | Concat demuxer/protocol/filter | Chunked FFmpeg encodes and the final join |
| `NotchLC_CLI_Documentation.txt` | NotchLCProcessor.exe options | Notch Encoder and the CommandLine plugin's NotchLC progress |

Also here: `stock-ae-scripts/`, Thinkbox's original AE submission scripts, for comparison with
the submitter.

## Caveats

- The farm runs **Deadline 10.1.23.6**. `Deadline Documentation.txt` was captured from the
  10.4 docs (its links point at /10.4/), and is RTF-escaped text. Where it disagrees with the
  stock plugin code (tag `stock-10.1.23.6`), the code wins.
- The FFmpeg and aerender docs describe current versions; check the farm's installed
  versions before relying on a newly added option.
- Not included on purpose: older copies of our own code that live in the Claude project
  knowledge base (AfterEffects.py, FFmpeg.py, CommandLine.py, FrameCheck.py, MediaEncoder
  plugin files, FFmpeg_Chunk.py, submit_chunked_test.py, submitter v1.99.04). The code in
  this repo is the current version; history is in git.
