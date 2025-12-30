/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./src/**/*.{js,jsx,ts,tsx,html}",
  ],
  safelist: [
    'from-[#667eea]',
    'to-[#764ba2]',
    'bg-gradient-to-br',
  ],
  theme: {
    extend: {
      colors: {
        primary: {
          50: '#f5f3ff',
          100: '#ede9fe',
          200: '#ddd6fe',
          300: '#c4b5fd',
          400: '#a78bfa',
          500: '#8b5cf6',
          600: '#7c3aed',
          700: '#6d28d9',
          800: '#5b21b6',
          900: '#4c1d95',
        },
        brand: {
          start: '#667eea',
          end: '#764ba2',
        },
      },
      backgroundImage: {
        'gradient-brand': 'linear-gradient(to bottom right, #667eea, #764ba2)',
      },
    },
  },
  plugins: [],
}
