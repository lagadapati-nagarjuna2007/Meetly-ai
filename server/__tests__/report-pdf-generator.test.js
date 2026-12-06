import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  generateAttendancePdfDoc,
  getAttendancePdfFileName
} from '../../src/utils/reportPdfGenerator.js'

describe('Meetly AI — Shared Attendance Report PDF Generator', () => {
  it('1. getAttendancePdfFileName generates sanitized lowercase filenames with underscores', () => {
    assert.equal(
      getAttendancePdfFileName('Q3 Team Retrospective & Planning'),
      'meetly_attendance_q3_team_retrospective_planning.pdf'
    )
    assert.equal(
      getAttendancePdfFileName('Engineering-Sync-2026/11/03!'),
      'meetly_attendance_engineering_sync_2026_11_03_.pdf'
    )
    assert.equal(
      getAttendancePdfFileName(''),
      'meetly_attendance_attendance.pdf'
    )
    assert.equal(
      getAttendancePdfFileName(null),
      'meetly_attendance_attendance.pdf'
    )
  })

  it('2. generateAttendancePdfDoc creates valid PDF document and returns fileName and safeTitle', () => {
    const meeting = {
      name: 'Cloudflare Migration Standup',
      date: 'November 3, 2026',
      duration: '45m 0s'
    }
    const records = [
      {
        participant_name: 'Alice Learner',
        participant_duration_seconds: 2400,
        attendance_percentage: 88.89,
        status: 'Present'
      },
      {
        participant_name: 'Bob Slacker',
        participant_duration_seconds: 300,
        attendance_percentage: 11.11,
        status: 'Absent'
      }
    ]

    const result = generateAttendancePdfDoc({ meeting, records })

    assert.ok(result.doc, 'PDF doc must be generated')
    assert.equal(result.safeTitle, 'cloudflare_migration_standup')
    assert.equal(result.fileName, 'meetly_attendance_cloudflare_migration_standup.pdf')
    assert.equal(result.doc.getNumberOfPages(), 1, 'Two records should easily fit on one page')

    // Verify output buffer/blob can be generated
    const arrayBuffer = result.doc.output('arraybuffer')
    assert.ok(arrayBuffer && arrayBuffer.byteLength > 0, 'PDF output arraybuffer must be valid')
  })

  it('3. generateAttendancePdfDoc automatically paginates for large participant rosters', () => {
    const meeting = {
      name: 'All Hands Meeting',
      date: 'November 3, 2026',
      duration: '1h 0m 0s'
    }
    // Generate 60 participants to force multi-page layout
    const records = []
    for (let i = 1; i <= 60; i++) {
      records.push({
        participant_name: `Participant ${i}`,
        participant_duration_seconds: 3000,
        attendance_percentage: 83.33,
        status: i % 5 === 0 ? 'Absent' : 'Present'
      })
    }

    const { doc } = generateAttendancePdfDoc({ meeting, records })
    assert.ok(doc.getNumberOfPages() > 1, '60 records must cause pagination into multiple pages')
  })

  it('4. generateAttendancePdfDoc handles missing meeting fields and empty records gracefully', () => {
    const result = generateAttendancePdfDoc({ meeting: {}, records: [] })
    assert.ok(result.doc)
    assert.equal(result.fileName, 'meetly_attendance_attendance.pdf')
    assert.equal(result.doc.getNumberOfPages(), 1)
  })
})
