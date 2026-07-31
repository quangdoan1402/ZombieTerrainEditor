/* ------------------------------------------------------------------------------
*
* File: CCSVToArray.hpp
*
* Author: Quang Doan
*
* Description: This is a function to read a CSV file into a 2D array 
*
* ==============================================================================
*/

#ifndef CCSVTOARRAY_HPP
#define CCSVTOARRAY_HPP

/** ------ Libraries ---------------------------------------------------------*/


/** ------ Project-specific header files -------------------------------------*/
#include <cmath>
#include <iostream>
#include <fstream>
#include <cassert>
#include "GlobalConfigurations.hpp"
#include "MemoryAllocations.hpp"
using namespace std;
using namespace memory;

inline
std::shared_ptr<memory::array2D_t<double>> CCSVToArray(string filename, const int N){
    std::ifstream file(filename);
    if (!file.is_open()) {
        std::cerr << "Error opening file: " << filename << std::endl;
        return nullptr; // Returns nullptr instead of an integer on failure
    }

    // Define a 2D array to store the CSV data
    std::shared_ptr<memory::array2D_t<double>> fPrimary;
    fPrimary = make_shared<array2D_t<double>>(allocateArray2D<double>(N, N));
    
    string line;
    int row = 0;

    // Store the CSV data from the CSV file to the 2D array
    while (getline(file, line) && row < N) {
        stringstream ss(line);
        string cell;
        int col = 0;
        while (getline(ss, cell, ',') && col < N) {
            try {
                // Convert string data to double explicitly
                (*fPrimary)[row][col] = std::stod(cell); 
            } 
            catch (const std::exception& e) {
                // Fallback to 0.0 if there is a missing/malformed cell value
                (*fPrimary)[row][col] = 0.0; 
            }
            col++;
        }
        row++;
        
    }
    // Close the file after read operation is complete
    file.close();

    // Return pointer
    return fPrimary;
}

#endif