/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        tape: {
          bg: '#060B19',
          card: '#0D162E',
          cardHover: '#121F40',
          border: '#1A2D57',
          borderActive: '#26427D',
          cyan: '#00E5FF',
          aqua: '#00F0FF',
          teal: '#00B4D8',
          blue: '#0077B6',
          deepBlue: '#023E8A',
          amber: '#F59E0B',
        }
      },
      boxShadow: {
        'cyan-glow': '0 0 25px -5px rgba(0, 229, 255, 0.35)',
        'cyan-sm': '0 0 15px -3px rgba(0, 229, 255, 0.25)',
      }
    },
  },
  plugins: [],
}
