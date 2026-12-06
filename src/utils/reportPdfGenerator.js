import { jsPDF } from 'jspdf'
import { formatDuration } from './durationHelper.js'

/**
 * Meetly AI — Shared Attendance Report PDF Generator
 *
 * Attendance Methodology:
 * Attendance is determined by authenticated server-side connection duration during
 * the meeting session (total verified connected time vs. total meeting duration),
 * rather than asserting physical biometric presence or continuous facial detection.
 */

/**
 * Computes a sanitized file name for the attendance report PDF.
 * @param {string} meetingName
 * @returns {string}
 */
export function getAttendancePdfFileName(meetingName) {
  const safeTitle = (meetingName || 'attendance').toLowerCase().replace(/[^a-z0-9]+/g, '_')
  return `meetly_attendance_${safeTitle}.pdf`
}

/**
 * Generates an attendance report PDF document matching Meetly AI branding and layout.
 *
 * @param {Object} options
 * @param {Object} options.meeting - { name: string, date: string, duration: string }
 * @param {Array<Object>} options.records - Array of attendance records
 * @returns {{ doc: jsPDF, fileName: string, safeTitle: string }}
 */
export function generateAttendancePdfDoc({ meeting = {}, records = [] }) {
  const doc = new jsPDF()
  const pageHeight = doc.internal.pageSize.height
  const margin = 20
  const lineSpacing = 7
  let cursorY = 20

  // Header: MEETLY AI
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(22)
  doc.setTextColor(124, 58, 237) // purple #7c3aed
  doc.text('MEETLY AI', margin, cursorY)
  cursorY += 10

  doc.setFontSize(14)
  doc.setTextColor(100, 116, 139) // slate gray #64748b
  doc.text('AI Attendance Report', margin, cursorY)
  cursorY += 10

  // Divider Line
  doc.setDrawColor(226, 232, 240)
  doc.setLineWidth(0.5)
  doc.line(margin, cursorY, 210 - margin, cursorY)
  cursorY += 12

  // Metadata Block
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(10)
  doc.setTextColor(71, 85, 105)
  doc.text('Meeting Name:', margin, cursorY)
  doc.setFont('helvetica', 'normal')
  doc.text(meeting.name || 'Untitled Meeting', margin + 35, cursorY)
  cursorY += 8

  doc.setFont('helvetica', 'bold')
  doc.text('Meeting Date:', margin, cursorY)
  doc.setFont('helvetica', 'normal')
  doc.text(meeting.date || 'N/A', margin + 35, cursorY)
  cursorY += 8

  doc.setFont('helvetica', 'bold')
  doc.text('Meeting Duration:', margin, cursorY)
  doc.setFont('helvetica', 'normal')
  doc.text(meeting.duration || 'N/A', margin + 35, cursorY)
  cursorY += 12

  // Divider Line
  doc.line(margin, cursorY, 210 - margin, cursorY)
  cursorY += 12

  // Table Header
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(10)
  doc.setTextColor(15, 23, 42)
  doc.text('Participant Name', margin, cursorY)
  doc.text('Participant Duration', margin + 65, cursorY)
  doc.text('Attendance %', margin + 115, cursorY)
  doc.text('Status', margin + 155, cursorY)
  cursorY += 6

  doc.setDrawColor(200, 200, 200)
  doc.line(margin, cursorY, 210 - margin, cursorY)
  cursorY += 10

  // Table Rows
  doc.setFont('helvetica', 'normal')
  records.forEach((rec) => {
    if (cursorY + lineSpacing > pageHeight - margin - 20) {
      doc.addPage()
      cursorY = margin
      // Repeat table header on new page
      doc.setFont('helvetica', 'bold')
      doc.text('Participant Name', margin, cursorY)
      doc.text('Participant Duration', margin + 65, cursorY)
      doc.text('Attendance %', margin + 115, cursorY)
      doc.text('Status', margin + 155, cursorY)
      cursorY += 6
      doc.line(margin, cursorY, 210 - margin, cursorY)
      cursorY += 10
      doc.setFont('helvetica', 'normal')
    }

    const participantSec = rec.participant_duration_seconds != null
      ? rec.participant_duration_seconds
      : (rec.presence_seconds != null ? rec.presence_seconds : 0)
    const durationFormatted = rec.participant_duration_formatted || formatDuration(participantSec)

    const isPresent = rec.status === 'Present'
    doc.setTextColor(51, 65, 85) // Slate-700
    doc.text(rec.participant_name || 'Anonymous', margin, cursorY)
    doc.text(durationFormatted, margin + 65, cursorY)

    const formattedPct = typeof rec.attendance_percentage === 'number'
      ? (rec.attendance_percentage % 1 === 0 ? `${rec.attendance_percentage}%` : `${Number(rec.attendance_percentage).toFixed(2)}%`)
      : `${rec.attendance_percentage}%`
    doc.text(formattedPct, margin + 115, cursorY)

    // Color status green if Present, red if Absent
    if (isPresent) {
      doc.setTextColor(16, 185, 129) // emerald-500 #10b981
    } else {
      doc.setTextColor(239, 68, 68) // red-500 #ef4444
    }
    doc.text(rec.status, margin + 155, cursorY)

    cursorY += 8
  })

  // Reset text color
  doc.setTextColor(51, 65, 85)

  // Footer divider
  cursorY += 5
  if (cursorY + 15 > pageHeight - margin) {
    doc.addPage()
    cursorY = margin
  }
  doc.setDrawColor(226, 232, 240)
  doc.line(margin, cursorY, 210 - margin, cursorY)
  cursorY += 10

  // Footer Note
  doc.setFont('helvetica', 'italic')
  doc.setFontSize(9)
  doc.setTextColor(148, 163, 184)
  doc.text('Generated by Meetly AI', margin, cursorY)

  const safeTitle = (meeting.name || 'attendance').toLowerCase().replace(/[^a-z0-9]+/g, '_')
  const fileName = `meetly_attendance_${safeTitle}.pdf`

  return {
    doc,
    fileName,
    safeTitle
  }
}
