import Brand from '../components/Brand'

export default function AuthLayout({ children }) {
  return (
    <main className="entry">
      <section className="poster">
        <Brand />
        <h2>Be in the room.<br/><em>Keep the notes.</em></h2>
        <p>Turn on AI summaries to capture decisions and next steps while you talk.</p>
      </section>
      <section className="entry-body">
        <Brand />
        {children}
      </section>
    </main>
  )
}
