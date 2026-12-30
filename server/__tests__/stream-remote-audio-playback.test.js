import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

describe('Meetly AI — Stream Remote Audio Playback Regression', () => {
  it('imports and renders ParticipantsAudio with rawRemoteParticipants inside StreamVideoInner', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'src/components/meeting/StreamVideoAdapter.jsx'),
      'utf8'
    )

    // Must import ParticipantsAudio from @stream-io/video-react-sdk
    assert.match(
      src,
      /import\s*\{[\s\S]*\bParticipantsAudio\b[\s\S]*\}\s*from\s*['"]@stream-io\/video-react-sdk['"]/
    )

    // Must render ParticipantsAudio inside StreamVideoInner using rawRemoteParticipants (not local/normalized)
    const innerStart = src.indexOf('export function StreamVideoInner')
    const adapterStart = src.indexOf('export default function StreamVideoAdapter')
    assert.ok(innerStart > -1 && adapterStart > innerStart)

    const innerBody = src.slice(innerStart, adapterStart)
    const audioTagMatches = innerBody.match(/<ParticipantsAudio\b[^>]*\/>/g) || []
    assert.equal(audioTagMatches.length, 1, 'Expected exactly one <ParticipantsAudio /> inside StreamVideoInner')
    assert.equal(
      audioTagMatches[0],
      '<ParticipantsAudio participants={rawRemoteParticipants || []} />',
      'StreamVideoInner must pass rawRemoteParticipants (not normalized participants or allParticipants)'
    )
  })
})
