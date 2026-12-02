import React from 'react';

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error("Tutorio UI Error Caught:", error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          minHeight: '100dvh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          background: '#0f172a',
          color: '#f8fafc',
          textAlign: 'center',
          fontFamily: "'Outfit', sans-serif"
        }}>
          <img
            src="/tutorio-final-icon.png"
            alt="Tutorio"
            style={{ width: '84px', height: '84px', borderRadius: '22px', marginBottom: '24px', boxShadow: '0 10px 30px rgba(0,0,0,0.5)' }}
          />
          <h2 style={{ fontSize: '1.5rem', marginBottom: '12px', fontWeight: '700' }}>
            Κάτι πήγε στραβά / Something went wrong
          </h2>
          <p style={{ color: '#94a3b8', maxWidth: '420px', fontSize: '0.95rem', marginBottom: '20px', lineHeight: '1.6' }}>
            Παρουσιάστηκε ένα μη αναμενόμενο σφάλμα. Τα τοπικά σας δεδομένα είναι ασφαλή. Πατήστε το παρακάτω κουμπί για επαναφόρτωση.
          </p>
          {this.state.error && (
            <div style={{
              background: 'rgba(239, 68, 68, 0.15)',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              color: '#fca5a5',
              padding: '12px 16px',
              borderRadius: '12px',
              maxWidth: '500px',
              margin: '0 auto 24px auto',
              fontSize: '0.85rem',
              fontFamily: 'monospace',
              textAlign: 'left',
              wordBreak: 'break-word',
              maxHeight: '180px',
              overflow: 'auto'
            }}>
              <strong>Error:</strong> {this.state.error.message || String(this.state.error)}
            </div>
          )}
          <button
            onClick={() => window.location.reload()}
            style={{
              background: 'linear-gradient(135deg, #38bdf8, #818cf8)',
              color: '#0f172a',
              border: 'none',
              padding: '14px 32px',
              borderRadius: '16px',
              fontSize: '1rem',
              fontWeight: '700',
              cursor: 'pointer',
              boxShadow: '0 4px 20px rgba(56, 189, 248, 0.3)'
            }}
          >
            Επαναφόρτωση Εφαρμογής / Reload App
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
